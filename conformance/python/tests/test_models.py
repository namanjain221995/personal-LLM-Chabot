"""GET /v1/models and /v1/models/{model} through the SDK (CONTRACT-3 §7, §15)."""
from __future__ import annotations

import re

import openai
import pytest

from techsara_conformance import asserts
from techsara_conformance.features import BUILT

KINDS = {"chat", "embedding", "rerank", "transcription"}
CAPABILITY_FLAGS = {"chat", "streaming", "vision", "tools", "embeddings", "rerank", "audio_transcription", "ocr", "background"}
#: CONTRACT-3 §15's public id rule. The optional generation number arrived on
#: 2026-12-04 with the second answer model (`techsara4-35b`, §8.9).
PUBLIC_ID = re.compile(r"techsara[0-9]*-[a-z0-9]+(-[a-z0-9]+)*")
#: §8.9: the thinking levels, in the order a model lists them.
ALL_LEVELS = ["off", "low", "high", "xhigh"]


def test_the_model_list_is_an_openai_list_that_includes_the_chat_model(make_client, target):
    client = make_client()
    raw = client.models.with_raw_response.list()
    assert raw.headers.get("x-request-id"), "every response carries X-Request-Id (§7)"
    page = raw.parse()
    ids = [m.id for m in page.data]
    assert ids, "the list is empty"
    assert target.models["chat"] in ids, f"{target.models['chat']} not in {ids}"
    for model in page.data:
        assert model.object == "model"
        assert model.owned_by == "techsara"
        assert PUBLIC_ID.fullmatch(model.id), f"an internal name leaked into the list: {model.id!r}"


def test_retrieving_a_listed_model_returns_the_same_object(client, target):
    listed = {m.id: m for m in client.models.list().data}
    model = client.models.retrieve(target.models["chat"])
    assert model.id == target.models["chat"]
    assert model.object == "model"
    assert model.model_dump() == listed[model.id].model_dump(), "retrieve and list disagree about the same model"


def test_retrieving_an_unknown_model_is_a_404_model_not_found_envelope(client):
    with pytest.raises(openai.NotFoundError) as caught:
        client.models.retrieve("techsara-no-such-model")
    asserts.sdk_error(caught.value, code="model_not_found")


@pytest.mark.feature("model_catalogue")
def test_every_listed_model_declares_kind_capabilities_endpoints_and_ceilings(client, target, features):
    # §15 (2026-11-20): `tools` is true on the chat model when tool calling is
    # built and switched on (§8.8), and false on every other model — except,
    # since 2026-12-04 (§8.9), the second answer model, on the deployments that
    # list it. A deployment without it simply never yields that id here.
    tools_built = features["tool_calling"].state == BUILT
    answer_models = {target.models["chat"], target.models["alt"]}
    for model in client.models.list().data:
        extra = model.model_dump()
        assert extra.get("kind") in KINDS, f"{model.id}: kind {extra.get('kind')!r}"
        capabilities = extra.get("capabilities") or {}
        assert CAPABILITY_FLAGS <= set(capabilities), f"{model.id}: capabilities missing {CAPABILITY_FLAGS - set(capabilities)}"
        expected_tools = tools_built and model.id in answer_models
        assert capabilities["tools"] is expected_tools, (
            f"{model.id}: tools is {capabilities['tools']!r}, expected {expected_tools} "
            f"(§15: true on {target.models['chat']} and, when listed, {target.models['alt']} only, "
            "when tool calling is built)"
        )
        assert isinstance(extra.get("endpoints"), list) and extra["endpoints"], f"{model.id}: no endpoints"
        for key in ("context_window", "max_input_tokens", "max_output_tokens", "default_max_output_tokens"):
            assert key in extra, f"{model.id}: {key} missing (null is allowed, absent is not)"
            assert extra[key] is None or (isinstance(extra[key], int) and extra[key] > 0), f"{model.id}: {key}={extra[key]!r}"
        assert isinstance(extra.get("limits"), dict), f"{model.id}: limits must be an object"


@pytest.mark.feature("reasoning_effort")
def test_every_model_states_its_thinking_levels(client, target):
    # §8.9 (2026-12-04): every model object carries `reasoning_efforts` —
    # ["off"] on a chat model that does not think on this API (the chat model
    # among them), the four levels on the second answer model, null on a model
    # that is not a chat model. The second answer model exists only where the
    # deployment runs it, so its checks apply only when the list carries it.
    listed = client.models.list().data
    ids = [m.id for m in listed]
    for model in listed:
        extra = model.model_dump()
        assert "reasoning_efforts" in extra, f"{model.id}: reasoning_efforts missing (null is allowed, absent is not)"
        levels = extra["reasoning_efforts"]
        if extra.get("kind") != "chat":
            assert levels is None, f"{model.id}: a {extra.get('kind')} model has reasoning_efforts {levels!r}, expected null"
            continue
        assert isinstance(levels, list) and levels and levels[0] == "off", f"{model.id}: reasoning_efforts {levels!r}"
        assert set(levels) <= set(ALL_LEVELS), f"{model.id}: a level §8.9 does not define in {levels!r}"
        if model.id == target.models["alt"]:
            assert levels == ALL_LEVELS, f"{model.id}: reasoning_efforts {levels!r}, §8.9 lists {ALL_LEVELS}"
        else:
            assert levels == ["off"], f"{model.id}: reasoning_efforts {levels!r}, §8.9: only the second answer model thinks"
    if target.models["alt"] in ids:
        assert target.models["chat"] in ids
        assert ids.index(target.models["alt"]) == ids.index(target.models["chat"]) + 1, (
            f"§8.9: the second answer model is listed right after {target.models['chat']}: {ids}"
        )


@pytest.mark.feature("model_catalogue")
def test_all_six_public_models_are_listed_with_their_kinds(client, target):
    listed = {m.id: m.model_dump() for m in client.models.list().data}
    expected = {
        target.models["chat"]: "chat",
        target.models["vision"]: "chat",
        target.models["ocr"]: "chat",
        target.models["embed"]: "embedding",
        target.models["rerank"]: "rerank",
        target.models["whisper"]: "transcription",
    }
    missing = sorted(set(expected) - set(listed))
    assert not missing, f"not listed: {missing} (listed: {sorted(listed)})"
    for model_id, kind in expected.items():
        assert listed[model_id].get("kind") == kind, f"{model_id}: kind {listed[model_id].get('kind')!r}, expected {kind}"


@pytest.mark.feature("output_ceiling")
def test_the_chat_model_advertises_the_one_million_token_output_ceiling(client, target):
    model = client.models.retrieve(target.models["chat"]).model_dump()
    assert model.get("max_output_tokens") == target.expected_chat_max_output_tokens, (
        f"max_output_tokens {model.get('max_output_tokens')!r}, CONTRACT-3 §8.3 promises "
        f"{target.expected_chat_max_output_tokens} (TECHSARA_EXPECT_CHAT_MAX_OUTPUT_TOKENS)"
    )
    assert model.get("default_max_output_tokens") == 8192, f"default {model.get('default_max_output_tokens')!r}"


@pytest.mark.feature("limits_off")
def test_no_ratelimit_headers_are_sent_when_limits_are_off(client):
    raw = client.models.with_raw_response.list()
    present = [h for h in ("ratelimit", "ratelimit-policy") if h in raw.headers]
    assert not present, f"limits are off by owner decision (§12.1) but the response carries {present}"
