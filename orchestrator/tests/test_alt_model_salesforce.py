"""The Salesforce path on the second answer model (owner, 2026-12-04).

When a turn chose the second model, the WHOLE in-app Salesforce path runs on
it: the sf_intel planner and its tool call (or guided JSON), the SQL and SOQL
writers, the chart spec, the main-model fallback of the route classifier and
the streamed answer. The same calls on a turn that did not choose it are
exactly today's. Recorded at `llm`'s own choke points with the base URL of
the client each request was handed to; the org and the warehouse are doubles.

The Salesforce bridge (the sf_assistant service and the SFK pipeline) answers
from its own, separately configured engine and is covered in
test_alt_model_chat.py: its answer is labelled as the first model's.
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import llm, main
from app.config import settings
from app.core.sf_intel import planner, tools
from app.core.sf_intel.models import AgentDecision, SalesforceQueryPlan
from app.engines import live_sf, router, sf_intel, sql
from tests.conftest import _materialize_test_user

MAIN_URL = "http://vllm-main.test:8000/v1"
MAIN_MODEL = "Qwen/Qwen3.6-35B-A3B-NVFP4"
ALT_URL = "http://alt-engine.test:8010/v1"
ALT_MODEL = "Qwen/Qwen4-35B-A3B-FP8"
ALT_ID = "techsara4-35b"

OPP_DESCRIBE = {
    "name": "Opportunity",
    "label": "Opportunity",
    "queryable": True,
    "fields": [
        {"name": "Id", "type": "id", "label": "Id"},
        {"name": "Name", "type": "string", "label": "Name"},
        {"name": "StageName", "type": "picklist", "label": "Stage"},
        {"name": "Amount", "type": "currency", "label": "Amount"},
    ],
}
ROWS = [
    {"Id": "1", "Name": "A", "StageName": "Won", "Amount": "100"},
    {"Id": "2", "Name": "B", "StageName": "Lost", "Amount": "300"},
]


def _decision() -> dict:
    return AgentDecision(
        action="EXECUTE_SALESFORCE",
        normalized_intent="open pipeline",
        resolved_slots={"object": "Opportunity", "date_range": "THIS_QUARTER"},
        structured_query_plan=SalesforceQueryPlan(
            object_api_name="Opportunity", select_fields=["Name", "StageName", "Amount"]
        ),
    ).model_dump(mode="json")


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


def _reply(content="", tool_calls=()):
    msg = SimpleNamespace(content=content, reasoning=None, model_extra=None, tool_calls=list(tool_calls))
    return SimpleNamespace(choices=[SimpleNamespace(message=msg, finish_reason="stop")], usage=None)


def _tool_call(name: str, arguments: dict):
    # The shape the engines' tool parsers return (verified live on the
    # second engine's qwen4 parser 2026-12-04: id, function.name, JSON string).
    return SimpleNamespace(
        id="chatcmpl-tool-1", type="function",
        function=SimpleNamespace(name=name, arguments=json.dumps(arguments)),
    )


@pytest.fixture()
def wire(monkeypatch):
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    monkeypatch.setattr(settings, "llm_model", MAIN_MODEL)
    monkeypatch.setattr(settings, "alt_main_base_url", "")
    monkeypatch.setattr(settings, "alt_main_model", "")
    monkeypatch.setattr(settings, "alt_main_public_id", ALT_ID)
    recorded: list = []
    clients: dict = {}

    def client(base_url, api_key=None, **options):
        return clients.setdefault(base_url, SimpleNamespace(base_url=base_url, api_key=api_key))

    monkeypatch.setattr(llm, "_client", client)

    async def fit(messages, *, base_url, model, requested_max_tokens=None):
        return list(messages), requested_max_tokens or 8192

    monkeypatch.setattr(llm.context, "fit_request", fit)

    async def primary_send(client, request, **kw):
        recorded.append({"url": client.base_url, "send_url": kw.get("base_url"), "request": dict(request)})
        if request.get("tools"):
            name = request["tools"][0]["function"]["name"]
            return _reply(tool_calls=[_tool_call(name, _decision())])
        if request.get("response_format"):
            return _reply(json.dumps(_decision()))
        if any("SOQL" in str(m.get("content")) for m in request["messages"]):
            return _reply("SELECT Name FROM Opportunity LIMIT 10")
        return _reply("```sql\nSELECT 1\n```")

    async def open_stream(client, request, **send):
        recorded.append({"url": client.base_url, "send_url": None, "request": dict(request)})
        return _Stream([_chunk(content="2 open "), _chunk(content="deals.", finish="stop")])

    monkeypatch.setattr(llm, "_primary_send", primary_send)
    monkeypatch.setattr(llm, "_open_stream", open_stream)
    llm.mark_fast_turn(False)
    yield recorded
    llm.mark_fast_turn(False)


def _configure_alt(monkeypatch):
    monkeypatch.setattr(settings, "alt_main_base_url", ALT_URL)
    monkeypatch.setattr(settings, "alt_main_model", ALT_MODEL)
    monkeypatch.setattr(settings, "alt_main_max_output_tokens", 32_768)
    monkeypatch.setattr(settings, "alt_main_context_tokens", 262_144)


@pytest.fixture()
def org(monkeypatch):
    """A fake org behind the real tool layer, and a schema summary."""
    from app.core import salesforce

    tools.clear_caches()
    monkeypatch.setattr(settings, "salesforce_intelligence_enabled", True)
    monkeypatch.setattr(settings, "salesforce_contextual_clarification_enabled", True)
    monkeypatch.setattr(settings, "sf_live_enabled", True)
    monkeypatch.setattr(salesforce, "configured", lambda: True)

    async def org_key():
        return "orgtest"

    async def describe_object(name):
        if name != "Opportunity":
            raise RuntimeError("no such object")
        return OPP_DESCRIBE

    async def run_soql_page(soql):
        return {"soql": soql, "rows": ROWS, "total_size": 2, "done": True, "next_records_url": ""}

    async def schema(*_a, **_k):
        return "Opportunity — fields: Id, Name, StageName, Amount", ["Opportunity"]

    monkeypatch.setattr(salesforce, "org_key", org_key)
    monkeypatch.setattr(salesforce, "describe_object", describe_object)
    monkeypatch.setattr(salesforce, "run_soql_page", run_soql_page)
    monkeypatch.setattr(tools, "get_salesforce_schema", schema)
    yield
    tools.clear_caches()


def _kwargs(entry) -> dict:
    return entry["request"]["extra_body"]["chat_template_kwargs"]


async def _emit_into(events):
    async def emit(event, data):
        events.append((event, dict(data)))

    return emit


def _run_sf_intel(question="Show my open pipeline this quarter", conversation_id="sf-alt"):
    events: list = []

    async def scenario():
        emit = await _emit_into(events)
        return await sf_intel.run(question, [], emit, conversation_id=conversation_id, effort="think")

    return asyncio.run(scenario()), events


def _run_sf_intel_on_alt(level: str, question="Show my open pipeline this quarter"):
    events: list = []

    async def scenario():
        emit = await _emit_into(events)
        with llm.use_alt_main(level):
            return await sf_intel.run(question, [], emit, conversation_id="sf-alt", effort="think")

    return asyncio.run(scenario()), events


# ---------------------------------------------------------------------------
# 1. The sf_intel engine: planner (tool call or guided JSON) + answer
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("tool_calling", [True, False])
def test_the_planner_and_the_answer_run_on_the_second_model(wire, org, monkeypatch, tool_calling):
    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "salesforce_planner_tool_calling", tool_calling)
    outcome, events = _run_sf_intel_on_alt("high")

    assert outcome.handled is True and outcome.answer == "2 open deals."
    assert wire, "nothing reached a model"
    assert all(e["url"] == ALT_URL for e in wire), [e["url"] for e in wire]
    assert all(e["request"]["model"] == ALT_MODEL for e in wire)
    planner_calls = [e for e in wire if e["request"].get("tools") or e["request"].get("response_format")]
    assert planner_calls, "the planner never called the model"
    if tool_calling:
        assert planner_calls[0]["request"]["tools"][0]["function"]["name"] == planner.DECISION_TOOL_NAME
    else:
        assert planner_calls[0]["request"]["response_format"]["type"] == "json_schema"
    # The planner asks for no thinking (a translation task): off on the second
    # model too, whatever the turn's level.
    for call in planner_calls:
        assert _kwargs(call) == {"enable_thinking": False}
    # The answer thinks at the turn's level.
    answers = [e for e in wire if e["request"].get("stream")]
    assert answers and all(_kwargs(e) == {"enable_thinking": True, "reasoning_effort": "high"} for e in answers)


def test_the_same_salesforce_turn_on_the_first_model_is_unchanged(wire, org, monkeypatch):
    monkeypatch.setattr(settings, "salesforce_planner_tool_calling", True)
    outcome, _ = _run_sf_intel(conversation_id="sf-main-1")
    baseline = [dict(e) for e in wire]
    assert outcome.handled and baseline and all(e["url"] == MAIN_URL for e in baseline)

    wire.clear()
    tools.clear_caches()
    _configure_alt(monkeypatch)
    outcome, _ = _run_sf_intel(conversation_id="sf-main-2")
    assert outcome.handled
    assert wire == baseline


# ---------------------------------------------------------------------------
# 2. The writers and helpers the Salesforce path calls
# ---------------------------------------------------------------------------


def test_sql_soql_chart_and_the_route_fallback_follow_the_choice(wire, monkeypatch):
    _configure_alt(monkeypatch)

    async def router_down(*a, **kw):
        raise RuntimeError("router endpoint down")

    monkeypatch.setattr(llm, "router_chat_completion", router_down)

    async def calls():
        await sql._ask_sql("how many open opportunities?", "TABLE opportunity(id, stagename)")
        await sql._ask_chart_model([{"role": "user", "content": "chart it"}])
        await live_sf.write_soql("how many open opportunities?")
        await router.route_request("count my open opportunities")

    async def on_alt():
        with llm.use_alt_main("low"):
            await calls()

    asyncio.run(on_alt())
    alt_calls = [dict(e) for e in wire]
    assert len(alt_calls) == 4, [e["request"]["messages"][0]["content"][:40] for e in alt_calls]
    assert all(e["url"] == ALT_URL and e["send_url"] == ALT_URL for e in alt_calls)
    assert all(e["request"]["model"] == ALT_MODEL for e in alt_calls)

    # The same calls on a turn that did not choose it: the first engine, as today.
    wire.clear()
    asyncio.run(calls())
    assert len(wire) == 4 and all(e["url"] == MAIN_URL and e["request"]["model"] == MAIN_MODEL for e in wire)
    for main_call, alt_call in zip(wire, alt_calls):
        # Same prompt and sizing; only the engine (and its thinking switch) differ.
        assert main_call["request"]["messages"] == alt_call["request"]["messages"]
        assert main_call["request"]["max_tokens"] == alt_call["request"]["max_tokens"]


def test_the_planner_uses_the_answering_engines_capabilities(wire, org, monkeypatch):
    """Tool calling is decided by the engine that answers: a second model that
    could not call tools sends the planner through guided JSON."""
    import dataclasses

    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "salesforce_planner_tool_calling", True)
    no_tools = dataclasses.replace(llm.alt_main_capabilities(), supports_tool_calling=False)
    monkeypatch.setattr(llm, "alt_main_capabilities", lambda: no_tools)
    outcome, _ = _run_sf_intel_on_alt("off")
    assert outcome.handled
    planner_calls = [e for e in wire if e["request"].get("tools") or e["request"].get("response_format")]
    assert planner_calls and not any(e["request"].get("tools") for e in planner_calls)
    assert all(e["url"] == ALT_URL for e in wire)


# ---------------------------------------------------------------------------
# 3. Through /chat: a Salesforce-mode turn on the second model
# ---------------------------------------------------------------------------


def test_a_salesforce_mode_turn_on_the_second_model_never_reaches_the_first(wire, org, monkeypatch):
    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "salesforce_planner_tool_calling", True)
    monkeypatch.setattr(settings, "living_knowledge_enabled", False)
    monkeypatch.setattr(settings, "web_memory_enabled", False)
    monkeypatch.setattr(settings, "freshness_router_enabled", False)
    monkeypatch.setattr(settings, "fact_extraction_enabled", False)
    monkeypatch.setenv("FAST_LANE_ENABLED", "false")

    async def router_chat_completion(messages, **kwargs):
        return json.dumps({"route": "sql"})

    async def embed(*a, **kw):
        return [0.1] * 8

    async def embed_many(texts, **kw):
        return [[0.1] * 8 for _ in texts]

    monkeypatch.setattr(llm, "router_chat_completion", router_chat_completion)
    monkeypatch.setattr(llm, "embed_query", embed)
    monkeypatch.setattr(llm, "embed_texts", embed_many)
    _materialize_test_user("local")
    with TestClient(main.app) as client:
        resp = client.post("/chat", json={
            "mode": "salesforce", "effort": "max", "model": "smart", "web_search": "off",
            "conversation_id": "sf-alt-route", "session_id": "sf-alt-route", "intent_id": "int-sf-alt-route",
            "messages": [{"role": "user", "content": "Show my open pipeline this quarter"}],
            "answer_model": ALT_ID, "reasoning_effort": "xhigh",
        })
    assert resp.status_code == 200, resp.text
    events = []
    for block in resp.text.split("\n\n"):
        lines = [ln for ln in block.split("\n") if ln and not ln.startswith(":")]
        if len(lines) >= 2 and lines[0].startswith("event: "):
            events.append((lines[0][7:], json.loads(lines[1][6:])))
    assert events[-1][0] == "done", events[-3:]
    meta = [d for k, d in events if k == "meta" and "route" in d][-1]
    assert meta["route"] == "sql" and meta.get("salesforce_mode") == "intelligence"
    assert meta["answer_model"] == ALT_ID and meta["reasoning_effort"] == "xhigh" and meta["effort"] == "think"
    assert "2 open deals." in "".join(d.get("text", "") for k, d in events if k == "token")

    assert wire and all(e["url"] == ALT_URL for e in wire), [e["url"] for e in wire]
    planner_calls = [e for e in wire if e["request"].get("tools")]
    assert planner_calls, "the planner's tool call never ran"
    answers = [e for e in wire if e["request"].get("stream")]
    assert answers and all(_kwargs(e) == {"enable_thinking": True, "reasoning_effort": "xhigh"} for e in answers)
