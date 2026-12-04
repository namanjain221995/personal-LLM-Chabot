"""The second answer model on /v1 (2026-12-04, docs/ALT-MODEL.md §4).

What is pinned:

- the catalogue: `techsara4-35b` after the flagship, `not_configured` (and
  never declared) until ALT_MAIN_BASE_URL and ALT_MAIN_MODEL are set; then a
  chat model with tools, vision, both endpoints and its own window, ceiling
  and `reasoning_efforts`; withdrawn when it would publish the main engine
  twice; its id guarded; `reasoning_efforts` on every chat model;
- the request field on both dialects (`reasoning.effort`, `reasoning_effort`),
  `none` == `off`, the default `off`, and the per-model refusal naming the
  field of the caller's dialect;
- the engine request: the second base URL and served name, the level in
  `chat_template_kwargs`, `max_tokens` as planned (thinking shares it, no
  65,536 floor), thinking dropped from the text and counted in usage;
- the choice is made inside the producer task, and an unconfigured second
  model fails retry-safe instead of answering from the first one;
- tools (a function call returned; a server tool round stays on the second
  model at the level) and JSON mode on the second model;
- the spec survives the durable store, and the second model is never
  continued;
- a request for `techsara-35b` reaches its engine exactly as before.
"""
from __future__ import annotations

import asyncio
import dataclasses
import json
from types import SimpleNamespace
from typing import Any, Dict, List

import pytest

from app import admission, breaker, continuity, engine_state, llm, metrics
from app.config import settings
from app.publicapi import (
    capacity,
    durable,
    engines,
    errors,
    liveness,
    models,
    planning,
    registry,
    router as public_router,
    streaming,
    tools,
)
from tests.test_publicapi_routes import (  # noqa: F401 - fixtures
    _auth,
    _pepper,
    api,
    platform,
)

ALT_URL = "http://vllm-alt.test:8010/v1"
ALT_MODEL = "Qwen/Qwen4-35B-A3B-FP8"
MAIN_URL = "http://vllm-main.test:8000/v1"
MAIN_MODEL = "Qwen/Qwen3.6-35B-A3B-NVFP4"
ALT = registry.TECHSARA4_35B
WEATHER = {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}


@pytest.fixture(autouse=True)
def _clean_state():
    engines.reset_probe_state()
    capacity.reset_for_tests()
    yield
    engines.reset_probe_state()
    capacity.reset_for_tests()


@pytest.fixture()
def configured(monkeypatch):
    """A deployment that runs the second answer model."""
    monkeypatch.setattr(settings, "alt_main_base_url", ALT_URL)
    monkeypatch.setattr(settings, "alt_main_model", ALT_MODEL)
    monkeypatch.setattr(settings, "search_provider", "searxng")
    monkeypatch.setattr(settings, "searxng_url", "http://searxng.test:8080")


def _model(model_id: str) -> registry.PublicModel:
    model = registry.resolve_public_model(model_id, allowed=None, overrides=None)
    assert model is not None, model_id
    return model


def _refusal(call) -> errors.ApiError:
    with pytest.raises(errors.ApiError) as raised:
        call()
    assert raised.value.status == 400
    return raised.value


def _responses(**fields: Any) -> Dict[str, Any]:
    body: Dict[str, Any] = {"model": ALT, "input": "hi"}
    body.update(fields)
    return body


def _chat(**fields: Any) -> Dict[str, Any]:
    body: Dict[str, Any] = {"model": ALT, "messages": [{"role": "user", "content": "hi"}]}
    body.update(fields)
    return body


def _plan(body: Dict[str, Any], *, chat: bool = False, **kwargs: Any) -> planning.GenerationPlan:
    if chat:
        request, _ = public_router._from_chat_completions(body)
        endpoint = registry.ENDPOINT_CHAT_COMPLETIONS
    else:
        request = models.parse_responses_request(body)
        endpoint = registry.ENDPOINT_RESPONSES
    return planning.plan_generation(request, _model(body["model"]), endpoint=endpoint, **kwargs)


def _spec(plan: planning.GenerationPlan, response_id: str = "resp_alt") -> streaming.GenerationSpec:
    return streaming.spec_from_plan(plan, response_id=response_id, created_at=1796400000)


# ------------------------------------------------------------- catalogue --


def test_unconfigured_the_second_model_is_catalogued_not_configured_and_reachable_nowhere():
    assert not llm.alt_main_configured()
    entries = {model.id: model for model in registry.catalogue()}
    assert list(entries)[:2] == [registry.TECHSARA_35B, ALT]
    assert entries[ALT].status == "not_configured" and entries[ALT].internal == ""
    assert ALT not in [model.id for model in registry.declared_models()]
    assert registry.resolve_public_model(ALT) is None
    assert engines.target(registry.ENGINE_ALT) is None


def test_configured_the_second_model_is_declared_after_the_flagship_with_its_own_numbers(configured):
    assert llm.alt_main_configured()
    declared = [model.id for model in registry.declared_models()]
    assert declared[:2] == [registry.TECHSARA_35B, ALT]
    model = _model(ALT)
    assert model.engine == registry.ENGINE_ALT and model.internal == ALT_MODEL
    wire = model.to_wire()
    assert wire["kind"] == "chat" and wire["status"] == "available"
    caps = wire["capabilities"]
    assert caps["chat"] and caps["streaming"] and caps["tools"] and caps["vision"] and caps["background"]
    assert wire["endpoints"] == ["/v1/responses", "/v1/chat/completions"]
    assert wire["context_window"] == 262_144
    assert wire["max_output_tokens"] == 32_768
    assert wire["default_max_output_tokens"] == 8192
    assert wire["max_input_tokens"] == 262_144 - int(settings.context_safety_margin) - registry.MIN_OUTPUT_TOKENS
    assert wire["limits"]["max_images_per_request"] == registry.MAIN_MAX_IMAGES
    assert wire["reasoning_efforts"] == ["off", "low", "high", "xhigh"]
    text = json.dumps(wire)
    assert ALT_MODEL not in text and "vllm-alt" not in text and "engine" not in wire and "internal" not in wire


def test_the_numbers_are_settings_and_the_served_window_only_narrows_them(configured, monkeypatch):
    monkeypatch.setattr(settings, "alt_main_context_tokens", 131_072)
    monkeypatch.setattr(settings, "alt_main_max_output_tokens", 16_384)
    assert (_model(ALT).context_window, _model(ALT).max_output_tokens) == (131_072, 16_384)
    registry.note_served_window(registry.ENGINE_ALT, ALT_URL, 65_536)
    assert (_model(ALT).context_window, _model(ALT).max_output_tokens) == (65_536, 16_384)
    registry.note_served_window(registry.ENGINE_ALT, ALT_URL, 1_000_000)
    assert _model(ALT).context_window == 131_072


def test_every_chat_model_lists_its_levels_and_a_model_that_writes_no_text_has_none(configured):
    for model in registry.catalogue():
        wire = model.to_wire()
        if model.kind != registry.KIND_CHAT:
            assert wire["reasoning_efforts"] is None, model.id
        elif model.id == ALT:
            assert wire["reasoning_efforts"] == list(registry.ALT_REASONING_EFFORTS)
        else:
            assert wire["reasoning_efforts"] == ["off"], model.id


def test_the_levels_here_are_the_levels_llm_knows():
    assert registry.ALT_REASONING_EFFORTS == llm.ALT_REASONING_EFFORTS
    assert models.REASONING_EFFORT_VALUES == ("off", "none", *llm.ALT_REASONING_EFFORTS[1:])
    assert llm.normalize_alt_effort("none") == registry.REASONING_OFF


@pytest.mark.parametrize(
    "field, value",
    [
        ("alt_main_base_url", None),  # the main engine's own address
        ("alt_main_model", None),  # the main checkpoint
        ("alt_main_model", ""),
        ("alt_main_base_url", ""),
    ],
)
def test_a_second_model_that_would_publish_the_main_engine_twice_or_names_nothing_is_withdrawn(
    configured, monkeypatch, field, value
):
    if value is None:
        value = settings.openai_base_url if field == "alt_main_base_url" else settings.llm_model
    monkeypatch.setattr(settings, field, value)
    assert ALT not in [model.id for model in registry.declared_models()]
    assert engines.target(registry.ENGINE_ALT) is None
    assert registry.declared_models()[0].id == registry.TECHSARA_35B


@pytest.mark.parametrize("public_id", ["techsara-35b", "techsara-ocr", "Qwen/Qwen4", "techsara4_35b", "gpt-5"])
def test_an_unusable_public_id_is_not_catalogued_and_never_shadows_another_model(configured, monkeypatch, public_id):
    monkeypatch.setattr(settings, "alt_main_public_id", public_id)
    entries = registry.catalogue()
    assert [model.engine for model in entries].count(registry.ENGINE_ALT) == 0
    assert [model.id for model in entries] == list(registry.PUBLIC_MODEL_IDS)
    assert _model(registry.TECHSARA_35B).engine == registry.ENGINE_MAIN


def test_another_techsara_id_is_honoured(configured, monkeypatch):
    monkeypatch.setattr(settings, "alt_main_public_id", "techsara-next")
    assert _model("techsara-next").engine == registry.ENGINE_ALT
    assert "techsara-next" in registry.public_model_ids()


def test_a_workspace_override_can_withdraw_the_second_model(configured):
    assert ALT in registry.public_model_ids()
    assert ALT not in [model.id for model in registry.public_models({ALT: False})]
    assert registry.resolve_public_model(ALT, overrides={ALT: False}) is None
    assert registry.resolve_public_model(ALT, allowed=[registry.TECHSARA_35B]) is None


def test_the_engine_target_and_the_capacity_gate(configured, monkeypatch):
    target = engines.target(registry.ENGINE_ALT)
    assert (target.base_url, target.model) == (ALT_URL, ALT_MODEL)
    assert engines.metrics_root(target) == "http://vllm-alt.test:8010"
    assert registry.ENGINE_ALT in engines.PROBED_CHAT_ENGINES
    assert registry.ENGINE_ALT not in engines.SIDECAR_CHAT_ENGINES
    assert capacity.snapshot()["alt"]["max_concurrent"] == 4
    monkeypatch.setattr(settings, "alt_main_max_concurrent", 2)
    assert capacity.snapshot()["alt"]["max_concurrent"] == 2
    assert capacity.gates_for(registry.ENGINE_ALT, registry.ENGINE_ALT) == ["alt"]

    async def scenario():
        async with capacity.hold("alt", wait_s=1), capacity.hold("alt", wait_s=1):
            with pytest.raises(errors.ApiError) as refused:
                async with capacity.hold("alt", wait_s=0.05):
                    pass
            return refused.value

    refusal = asyncio.run(scenario())
    assert refusal.status == 503 and refusal.code == "model_unavailable"


def test_the_second_models_checkpoint_may_not_be_published_under_another_engine(configured):
    with pytest.raises(registry.InternalTargetError):
        registry.guard_internal_target(ALT_MODEL, engine=registry.ENGINE_ROUTER)
    with pytest.raises(registry.InternalTargetError):
        registry.guard_internal_target(ALT_URL, engine=registry.ENGINE_ALT)
    with pytest.raises(registry.InternalTargetError):
        registry.guard_public_id("vllm-alt.test")


# ------------------------------------------------------------ validation --


@pytest.mark.parametrize("effort, level", [(None, "off"), ("off", "off"), ("none", "off"), ("low", "low"),
                                           ("high", "high"), ("xhigh", "xhigh")])
def test_both_dialects_read_the_level_and_none_is_off(effort, level):
    fields = {} if effort is None else {"reasoning": {"effort": effort}}
    assert models.parse_responses_request(_responses(**fields)).reasoning_effort() == level
    chat_fields = {} if effort is None else {"reasoning_effort": effort}
    request, _ = public_router._from_chat_completions(_chat(**chat_fields))
    assert request.reasoning_effort() == level
    request, _ = public_router._from_chat_completions(_chat(reasoning_effort=None))
    assert request.reasoning_effort() == "off"
    assert models.parse_responses_request(_responses(reasoning={})).reasoning_effort() == "off"
    assert models.parse_responses_request(_responses(reasoning=None)).reasoning_effort() == "off"


@pytest.mark.parametrize(
    "reasoning, param",
    [
        ({"effort": "medium"}, "reasoning.effort"),
        ({"effort": "minimal"}, "reasoning.effort"),
        ({"effort": 1}, "reasoning.effort"),
        ({"effort": "high", "summary": "auto"}, "reasoning.summary"),
        ("high", "reasoning"),
    ],
)
def test_a_malformed_responses_reasoning_is_a_400_naming_it(reasoning, param):
    refusal = _refusal(lambda: models.parse_responses_request(_responses(reasoning=reasoning)))
    assert refusal.param == param


@pytest.mark.parametrize("value", ["medium", "minimal", "HIGH", 2, {"effort": "high"}])
def test_a_malformed_chat_reasoning_effort_is_a_400_naming_it(value):
    refusal = _refusal(lambda: public_router._from_chat_completions(_chat(reasoning_effort=value)))
    assert refusal.param == "reasoning_effort"


def test_thinking_off_in_chat_template_kwargs_contradicts_a_level():
    refusal = _refusal(
        lambda: public_router._from_chat_completions(
            _chat(reasoning_effort="high", chat_template_kwargs={"enable_thinking": False})
        )
    )
    assert refusal.param == "reasoning_effort"
    for agreeing in ("off", "none"):
        public_router._from_chat_completions(
            _chat(reasoning_effort=agreeing, chat_template_kwargs={"enable_thinking": False})
        )
    refusal = _refusal(
        lambda: public_router._from_chat_completions(_chat(chat_template_kwargs={"enable_thinking": True}))
    )
    assert refusal.param == "chat_template_kwargs.enable_thinking"


@pytest.mark.parametrize("level", ["low", "high", "xhigh"])
def test_a_model_that_does_not_think_refuses_a_level_in_the_callers_dialect(configured, level):
    for model_id in (registry.TECHSARA_35B, registry.TECHSARA_8B_VISION):
        body = _responses(model=model_id, reasoning={"effort": level})
        assert _refusal(lambda: _plan(body)).param == "reasoning.effort"
        chat = _chat(model=model_id, reasoning_effort=level)
        refusal = _refusal(lambda: _plan(chat, chat=True))
        assert refusal.param == "reasoning_effort"
        assert f"`{level}`" in refusal.message and model_id in refusal.message
    assert _plan(_responses(reasoning={"effort": level})).reasoning_effort == level


def test_off_and_none_are_accepted_everywhere_and_carry_nothing_for_a_model_that_does_not_think(configured):
    for effort in ("off", "none"):
        assert _plan(_responses(model=registry.TECHSARA_35B, reasoning={"effort": effort})).reasoning_effort is None
        assert _plan(_chat(model=registry.TECHSARA_35B, reasoning_effort=effort), chat=True).reasoning_effort is None
        assert _plan(_responses(reasoning={"effort": effort})).reasoning_effort == "off"


# --------------------------------------------------------------- the plan --


def test_the_plan_gates_and_sizes_like_the_main_model_and_carries_the_level(configured):
    off = _plan(_responses())
    assert off.reasoning_effort == "off" and off.gate_engine == "alt" and off.gate_weight_tokens == 0
    assert not off.yield_to_chat
    assert off.requested_max_output_tokens == off.max_tokens_for_engine == 8192
    explicit = _plan(_responses(max_output_tokens=900, reasoning={"effort": "high"}))
    assert explicit.reasoning_effort == "high"
    assert explicit.requested_max_output_tokens == explicit.max_tokens_for_engine == 900
    spec = _spec(explicit)
    assert spec.engine == registry.ENGINE_ALT and spec.reasoning_effort == "high" and spec.gate_engine == "alt"
    assert spec.effort == streaming.PUBLIC_EFFORT


def test_a_thinking_request_that_names_no_budget_gets_the_models_ceiling(configured):
    for level in ("low", "high", "xhigh"):
        plan = _plan(_responses(reasoning={"effort": level}))
        assert plan.requested_max_output_tokens == 32_768
        assert plan.explicit_max_output_tokens is False
    project = _plan(_responses(reasoning={"effort": "high"}), project_max_output_tokens=4000)
    assert project.requested_max_output_tokens == 4000
    refusal = _refusal(lambda: _plan(_responses(max_output_tokens=40_000, reasoning={"effort": "high"})))
    assert refusal.param == "max_output_tokens"


def test_json_mode_and_tools_are_planned_on_the_second_model(configured):
    fmt = _plan(_responses(text={"format": {"type": "json_object"}}, reasoning={"effort": "low"}))
    assert fmt.response_format == {"type": "json_object"}
    with_tools = _plan(_responses(tools=[{"type": "web_search"}]))
    assert with_tools.tools["server"] == ["web_search"]


def test_the_spec_survives_the_durable_store_and_an_old_row_loads_without_a_level(configured):
    spec = _spec(_plan(_responses(reasoning={"effort": "xhigh"})))
    stored, _ = durable.spec_to_json(spec)
    assert stored["reasoning_effort"] == "xhigh"
    assert durable.spec_from_json(stored) == spec
    stored.pop("reasoning_effort")
    assert durable.spec_from_json(stored).reasoning_effort is None
    assert streaming._alt_level(durable.spec_from_json(stored)) == "off"


def test_the_guard_retry_and_applied_rules_treat_the_second_model_like_the_main_one(configured):
    spec = _spec(_plan(_responses(max_output_tokens=1000)))
    assert type(streaming._default_guard(spec)) is liveness.SidecarGuard
    applied = planning.applied_max_output_tokens(
        engine=registry.ENGINE_ALT, requested=1000, planned=1000, context_window=262_144,
        reserve=512, llm_applied=777,
    )
    assert applied == 777
    spec = streaming.GenerationSpec(
        response_id="resp_alt", model=ALT, messages=[{"role": "user", "content": "x"}], max_tokens=10_000,
        temperature=0.2, created_at=1, engine=registry.ENGINE_ALT, context_window=12_000,
        bounded_input_tokens=5_000, requested_max_output_tokens=10_000,
    )
    assert streaming.Generation(spec)._window_retry_tokens() == 7_000


# ------------------------------------------------------ the engine request --


class _Stream:
    def __init__(self, script: Dict[str, Any]) -> None:
        self.script = script

    def __aiter__(self):
        return self._iter()

    async def _iter(self):
        for thought in self.script["reasoning"]:
            yield SimpleNamespace(
                choices=[SimpleNamespace(delta=SimpleNamespace(content=None, reasoning=thought), finish_reason=None)],
                usage=None,
            )
        pieces = self.script["content"]
        for index, text in enumerate(pieces):
            last = index == len(pieces) - 1
            yield SimpleNamespace(
                choices=[SimpleNamespace(delta=SimpleNamespace(content=text), finish_reason="stop" if last else None)],
                usage=None,
            )
        prompt, completion = self.script["usage"]
        yield SimpleNamespace(choices=[], usage=SimpleNamespace(prompt_tokens=prompt, completion_tokens=completion))

    async def close(self) -> None:
        pass


class _Client:
    def __init__(self, base_url: str, sent: List[Dict[str, Any]], script: Dict[str, Any]) -> None:
        self.base_url = base_url
        self.sent = sent
        self.script = script
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, **request):
        self.sent.append({"base_url": self.base_url, **request})
        return _Stream(self.script)


@pytest.fixture()
def wire(monkeypatch, configured):
    """The REAL `llm.stream_chat_events` against a fake OpenAI client that
    records which base URL each request was sent to, behind the real breaker
    and admission lanes (as tests/test_llm_public_stream_kwargs.py)."""
    metrics.reset()
    breaker.reset()
    engine_state.reset()
    continuity.reset()
    admission.reset()
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    monkeypatch.setattr(settings, "llm_model", MAIN_MODEL)
    monkeypatch.setattr(settings, "max_output_tokens", 65_536)
    monkeypatch.setattr(settings, "admission_normal_max", 1)
    monkeypatch.setattr(settings, "admission_max_waiting", 0)
    monkeypatch.setattr(settings, "admission_normal_wait_s", 30.0)
    monkeypatch.setattr(admission, "_POLL_S", 0.02)
    breaker.install("main", breaker.Breaker("main", external_open=engine_state.external_open))
    sent: List[Dict[str, Any]] = []
    script: Dict[str, Any] = {"reasoning": [], "content": ["3", "91"], "usage": (38, 2)}

    def client(base_url, api_key=None, **options):
        return _Client(base_url, sent, script)

    monkeypatch.setattr(llm, "_client", client)

    async def fit(messages, *, base_url, model, requested_max_tokens=None):
        return list(messages), requested_max_tokens or 64

    monkeypatch.setattr(llm.context, "fit_request", fit)
    yield SimpleNamespace(sent=sent, script=script)
    admission.reset()
    breaker.reset()
    engine_state.reset()
    continuity.reset()
    metrics.reset()


def _complete(spec: streaming.GenerationSpec) -> streaming.StreamOutcome:
    return asyncio.run(streaming.run_to_completion(spec))


@pytest.mark.parametrize(
    "effort, kwargs",
    [
        (None, {"enable_thinking": False}),
        ("off", {"enable_thinking": False}),
        ("low", {"enable_thinking": True, "reasoning_effort": "low"}),
        ("high", {"enable_thinking": True, "reasoning_effort": "high"}),
        ("xhigh", {"enable_thinking": True, "reasoning_effort": "xhigh"}),
    ],
)
def test_the_engine_request_goes_to_the_second_engine_with_its_level(wire, effort, kwargs):
    fields: Dict[str, Any] = {"max_output_tokens": 300}
    if effort is not None:
        fields["reasoning"] = {"effort": effort}
    outcome = _complete(_spec(_plan(_responses(**fields))))
    assert outcome.status == "completed" and outcome.text == "391"
    (request,) = wire.sent
    assert request["base_url"] == ALT_URL and request["model"] == ALT_MODEL
    assert request["extra_body"] == {"chat_template_kwargs": kwargs}
    # The thinking plan samples nothing (tests/test_publicapi_sampling_untouched.py).
    assert request["temperature"] == 0.2
    for key in ("top_p", "presence_penalty", "frequency_penalty", "seed"):
        assert key not in request
    # Thinking shares the caller's budget: never the chat surface's 65,536
    # floor, and the ceiling reported is what was sent.
    assert request["max_tokens"] == 300 and outcome.max_output_tokens == 300


def test_thinking_is_dropped_from_the_answer_and_counted_in_usage(wire):
    wire.script.update(reasoning=["Seventeen", " times", " 23"], usage=(38, 5))
    outcome = _complete(_spec(_plan(_responses(reasoning={"effort": "high"}))))
    assert outcome.text == "391"
    assert outcome.usage["completion_tokens"] == 5
    assert outcome.response().usage.output_tokens == 5


def test_a_stream_cut_before_the_usage_chunk_counts_the_thinking_deltas(configured):
    spec = _spec(_plan(_responses(reasoning={"effort": "high"})))
    generation = streaming.Generation(spec)
    generation.streamed_deltas = 7  # four thoughts and three answer pieces
    counted = generation._counted_usage()
    assert counted["completion_tokens"] == 7 and counted["source"] == streaming.USAGE_COUNTED_AT_STOP


def test_a_techsara_35b_request_reaches_its_engine_exactly_as_before(wire):
    main = registry.TECHSARA_35B
    plain = _spec(_plan(_responses(model=main, max_output_tokens=300)))
    for effort in ("off", "none"):
        spec = _spec(_plan(_responses(model=main, max_output_tokens=300, reasoning={"effort": effort})))
        # Equal field for field; `item_id` is random per spec.
        assert dataclasses.replace(spec, item_id=plain.item_id) == plain and spec.reasoning_effort is None
    _complete(plain)
    _complete(_spec(_plan(_chat(model=main, max_tokens=300, reasoning_effort="none"), chat=True)))
    first, second = wire.sent
    assert first == second
    assert first["base_url"] == MAIN_URL and first["model"] == MAIN_MODEL
    assert set(first) == {"base_url", "model", "messages", "temperature", "max_tokens", "stream",
                          "stream_options", "extra_body"}
    assert first["extra_body"] == {"chat_template_kwargs": {"enable_thinking": False}}
    assert first["max_tokens"] == 300


# ------------------------------------------------ the choice, in the task --


class _Script:
    """`llm.stream_chat_events`, stubbed: one scripted list of events per
    model call, keeping each call's keywords and which model it was made on."""

    def __init__(self, *rounds: List[tuple]) -> None:
        self.rounds = list(rounds)
        self.calls: List[Dict[str, Any]] = []

    def __call__(self, messages, **kwargs):
        self.calls.append(
            {
                "messages": [dict(m) for m in messages],
                "alt": llm.alt_main_active(),
                "level": llm.alt_reasoning_effort(),
                **kwargs,
            }
        )
        script = self.rounds.pop(0) if self.rounds else [("token", "done")]
        return self._run(script)

    async def _run(self, script):
        for event in script:
            await asyncio.sleep(0)
            yield event


@pytest.fixture()
def script(monkeypatch):
    def install(*rounds: List[tuple]) -> _Script:
        fake = _Script(*rounds)
        monkeypatch.setattr(llm, "stream_chat_events", fake)
        monkeypatch.setattr(llm, "reset_usage", lambda: None)
        monkeypatch.setattr(llm, "get_usage", lambda: {"prompt_tokens": 10, "completion_tokens": 5, "calls": 1})
        return fake

    return install


def _tool_call(index: int, name: str, arguments: str) -> List[tuple]:
    return [
        ("tool_call", json.dumps({"index": index, "id": "chatcmpl-tool-x", "name": name, "arguments": ""})),
        ("tool_call", json.dumps({"index": index, "id": "", "name": "", "arguments": arguments})),
    ]


def test_the_choice_is_made_inside_the_producer_and_never_leaks(configured, script):
    fake = script([("reasoning", "hm"), ("token", "391")])
    outcome = _complete(_spec(_plan(_responses(reasoning={"effort": "xhigh"}))))
    assert outcome.text == "391"
    (call,) = fake.calls
    assert call["alt"] is True and call["level"] == "xhigh"
    assert call["effort"] == streaming.THINKING_EFFORT and call["answer_plan"].enable_thinking is True
    assert dict(call["answer_plan"].sampling) == {}
    assert llm.alt_main_active() is False


def test_off_is_the_default_and_makes_a_plain_call(configured, script):
    fake = script([("token", "391")])
    _complete(_spec(_plan(_responses())))
    (call,) = fake.calls
    assert call["alt"] is True and call["level"] == "off"
    assert call["effort"] == streaming.PUBLIC_EFFORT and "answer_plan" not in call


def test_the_main_model_is_never_called_inside_the_choice(configured, script):
    fake = script([("token", "391")])
    _complete(_spec(_plan(_responses(model=registry.TECHSARA_35B))))
    (call,) = fake.calls
    assert call["alt"] is False and call["effort"] == streaming.PUBLIC_EFFORT and "answer_plan" not in call


def test_an_unconfigured_second_model_fails_retry_safe_and_never_falls_back(configured, script, monkeypatch):
    fake = script([("token", "from the wrong model")])
    spec = _spec(_plan(_responses(reasoning={"effort": "high"})))
    monkeypatch.setattr(settings, "alt_main_base_url", "")
    outcome = _complete(spec)
    assert outcome.status == "failed" and outcome.text == ""
    assert outcome.error.status == 503 and outcome.error.code == "model_unavailable"
    assert fake.calls == []


# ---------------------------------------------------- tools and JSON mode --


def test_a_function_call_on_the_second_model_is_returned_to_the_caller(configured, script):
    fake = script([*_tool_call(0, "get_weather", '{"city": "Pune"}')])
    body = _responses(
        reasoning={"effort": "low"},
        tools=[{"type": "function", "name": "get_weather", "parameters": WEATHER}],
        tool_choice="required",
    )
    outcome = _complete(_spec(_plan(body)))
    assert outcome.status == "completed" and outcome.chat_finish_reason() == "tool_calls"
    assert [(c["name"], c["arguments"]) for c in outcome.tool_calls] == [("get_weather", '{"city": "Pune"}')]
    (call,) = fake.calls
    assert call["alt"] is True and call["level"] == "low" and call["tool_choice"] == "required"
    assert [d["function"]["name"] for d in call["tools"]] == ["get_weather"]


def test_a_server_tool_round_stays_on_the_second_model_at_the_level(configured, script, monkeypatch):
    from app.engines import search

    seen: List[Dict[str, Any]] = []

    async def web_context(query: str, **kwargs: Any):
        seen.append({"query": query, "alt": llm.alt_main_active(), "level": llm.alt_reasoning_effort()})
        return "[1] Example (https://example.com/a) — undated\nPune is 31 C today.", [{"n": 1, "url": "https://example.com/a"}]

    monkeypatch.setattr(search, "web_context", web_context)
    fake = script(
        [("reasoning", "search"), *_tool_call(0, "web_search", '{"query": "weather in Pune"}')],
        [("reasoning", "answer"), ("token", "It is 31 C in Pune.")],
    )
    outcome = _complete(_spec(_plan(_responses(reasoning={"effort": "high"}, tools=[{"type": "web_search"}]))))
    assert outcome.status == "completed" and outcome.text == "It is 31 C in Pune."
    assert seen == [{"query": "weather in Pune", "alt": True, "level": "high"}]
    first, second = fake.calls
    for call in (first, second):
        assert call["alt"] is True and call["level"] == "high"
        assert call["effort"] == streaming.THINKING_EFFORT and call["answer_plan"].enable_thinking is True
    assert [m["role"] for m in second["messages"]] == ["user", "assistant", "tool"]
    # The thought counts against the request's budget like the answer does.
    assert second["max_tokens"] == 32_768 - 3


def test_json_mode_reaches_the_second_engine(wire):
    outcome = _complete(_spec(_plan(_responses(text={"format": {"type": "json_object"}}, max_output_tokens=200))))
    assert outcome.status == "completed"
    (request,) = wire.sent
    assert request["base_url"] == ALT_URL and request["response_format"] == {"type": "json_object"}


# ---------------------------------------------------------- continuation --


@pytest.mark.parametrize("effort", ["off", "high"])
def test_the_second_model_is_never_continued(configured, effort):
    spec = _spec(_plan(_responses(reasoning={"effort": effort})))
    generation = streaming.Generation(
        spec,
        messages=[*spec.messages, {"role": "assistant", "content": "The answer is"}],
        continue_final_message=True,
    )
    with pytest.raises(streaming.ContinuationUnsupported):
        generation._open_engine_stream()


# ---------------------------------------------------------------- routes --


@pytest.fixture()
def routed(configured):
    # The router probes the served window before planning: answer it from
    # the cache rather than the network.
    registry.note_served_window(registry.ENGINE_ALT, ALT_URL, 262_144)


def test_the_models_list_shows_the_second_model_only_when_configured(api, monkeypatch):
    response = api.get("/v1/models", headers=_auth())
    assert response.status_code == 200, response.text
    assert ALT not in [m["id"] for m in response.json()["data"]]
    assert api.get(f"/v1/models/{ALT}", headers=_auth()).status_code == 404
    monkeypatch.setattr(settings, "alt_main_base_url", ALT_URL)
    monkeypatch.setattr(settings, "alt_main_model", ALT_MODEL)
    data = api.get("/v1/models", headers=_auth()).json()["data"]
    assert [m["id"] for m in data][:2] == [registry.TECHSARA_35B, ALT]
    assert data[1]["reasoning_efforts"] == ["off", "low", "high", "xhigh"]
    assert data[0]["reasoning_efforts"] == ["off"]
    single = api.get(f"/v1/models/{ALT}", headers=_auth())
    assert single.status_code == 200 and single.json()["context_window"] == 262_144


def test_a_chat_request_with_a_level_runs_on_the_second_model(api, routed, script):
    fake = script([("reasoning", "hm"), ("token", "391")])
    response = api.post("/v1/chat/completions", json=_chat(reasoning_effort="high", store=False), headers=_auth())
    assert response.status_code == 200, response.text
    assert response.json()["choices"][0]["message"]["content"] == "391"
    assert response.json()["model"] == ALT
    (call,) = fake.calls
    assert call["alt"] is True and call["level"] == "high"


def test_a_responses_request_with_a_level_runs_on_the_second_model(api, routed, script):
    fake = script([("token", "391")])
    body = _responses(reasoning={"effort": "low"}, store=False)
    response = api.post("/v1/responses", json=body, headers=_auth())
    assert response.status_code == 200, response.text
    assert response.json()["output"][0]["content"][0]["text"] == "391"
    assert fake.calls[0]["level"] == "low"


def test_a_level_on_the_first_model_is_a_400_on_the_route_and_reaches_no_engine(api, routed, script):
    fake = script([("token", "never")])
    body = {"model": registry.TECHSARA_35B, "messages": [{"role": "user", "content": "hi"}], "reasoning_effort": "high"}
    response = api.post("/v1/chat/completions", json=body, headers=_auth())
    assert response.status_code == 400
    assert response.json()["error"]["param"] == "reasoning_effort"
    response = api.post(
        "/v1/responses", json={"model": registry.TECHSARA_35B, "input": "hi", "reasoning": {"effort": "xhigh"}},
        headers=_auth(),
    )
    assert response.status_code == 400 and response.json()["error"]["param"] == "reasoning.effort"
    assert fake.calls == []


def test_the_second_model_is_refused_by_name_when_not_configured(api, script):
    fake = script([("token", "never")])
    response = api.post("/v1/responses", json=_responses(store=False), headers=_auth())
    assert response.status_code == 404 and response.json()["error"]["code"] == "model_not_found"
    assert fake.calls == []


def test_the_openapi_document_describes_the_field_on_both_dialects(configured):
    from app.publicapi import openapi

    schemas = openapi.public_openapi()["components"]["schemas"]
    assert schemas["ResponsesRequest"]["properties"]["reasoning"]["properties"]["effort"]["enum"][:5] == list(
        models.REASONING_EFFORT_VALUES
    )
    assert "reasoning_effort" in schemas["ChatCompletionRequest"]["properties"]
    assert "reasoning_efforts" in schemas["Model"]["required"]
    assert set(public_router._CHAT_FIELDS) <= set(schemas["ChatCompletionRequest"]["properties"])
    assert f"`{ALT}`" in schemas["ResponsesRequest"]["properties"]["tools"]["description"]


def test_the_openapi_document_names_no_second_model_when_unconfigured():
    from app.publicapi import openapi

    assert ALT not in json.dumps(openapi.public_openapi())
