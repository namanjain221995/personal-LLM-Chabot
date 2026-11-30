"""The memory-live fixes of 2026-11-30: memory went on and the owner's follow-ups failed on the live site (the release
ask log of 2026-11-30, rows 3 to 9, and a fragment refusal in shadow at 14:59 UTC). Every name here is made up (the
memory fixture's Dept One, Dept Two, Golf Desk); the chains are ``tests/chains/memory_live.json``.

1. Memory never answers worse than memory off: a resolver reply that only refuses (``check_no_link`` and every other
   failed check, a clarify built from the plan with nothing to pick and nothing named, an unclear reply with no code, a
   failed model call) goes to the v1 path (``resolver.settle``); a choice clarify and the coded clarify stay.
2. A complete question that names its own subject and points at nothing runs as typed (``_Job._stands_alone``), and
   a model's follow of the last answer's records for such a question goes to the v1 path.
3. After a knowledge answer (the plan one answer old, no gap), "that team" goes to the v1 rewrite, which reads the
   latest turns; the older plan is not patched.
4. "list the members of it" after a count of one record's records lists the counted records (``follow_set`` to the
   count's own object: ``list_records`` with the count's filters).
"""
from __future__ import annotations

import datetime as dt
import json

import pytest

import chain_runner as CR
from sf_assistant.agent import query_state as Q
from sf_assistant.agent import resolver as R

CHAINS = {c["id"]: c for c in CR.load_chains() if c["file"] == "memory_live.json"}
FULL = "Please ask the full question"
TODAY = dt.date(2026, 10, 13)


def _answers(outs):
    return [(s.reply.get("status"), s.reply.get("answer") or "") for s in outs if s.out is not None]


# ------------------------------------------------------------------------------------------------ rows 3 to 9
@pytest.mark.parametrize("chain_id", ["ML01", "ML02", "ML03", "ML04"])
def test_the_owner_chains_answer_in_off_shadow_and_on_and_on_is_never_worse(chain_id, tmp_path, monkeypatch):
    """Rows 3-9 in shape: what is a department, its members by "it", the same as two complete questions, a knowledge
    answer, "that team"; then a failed link check, an unreadable reply and the live fragment shape. No step of any
    mode asks for the full question, and every step on answers where off answers."""
    runs = {}
    for name, memory in (("off", CR.OFF), ("shadow", CR.SHADOW), ("on", CR.ON)):
        with monkeypatch.context() as mp:
            runs[name] = CR.run_chain(CHAINS[chain_id], memory, tmp_path / name, mp)
    CR.check_chain(CHAINS[chain_id], runs["on"])
    CR.check_parity(CHAINS[chain_id], runs["off"], runs["shadow"])
    for name, outs in runs.items():
        for status, answer in _answers(outs):
            assert FULL not in answer and "I could not find how" not in answer, (name, answer)
    for (off_status, _a), (on_status, _b) in zip(_answers(runs["off"]), _answers(runs["on"])):
        assert on_status == "answered" or off_status != "answered", (off_status, on_status)


def test_row_4_lists_the_counted_members_and_rows_5_and_6_run_as_typed(tmp_path, monkeypatch):
    outs = CR.run_chain(CHAINS["ML01"], CR.ON, tmp_path, monkeypatch)
    four, five, six = outs[1], outs[2], outs[3]
    ev = [e for e in four.evidence if e.tool == "list_records"]
    assert ev and ev[-1].model_result["total_count"] == 4
    assert {r["Name"] for r in ev[-1].model_result["rows"]} >= {"Recruiter A", "Papa Quinn", "Romeo Stark"}
    for s in (five, six):
        assert s.calls["resolve"] == 0 and s.reply["reason"] == "new"
    nine = outs[5]
    assert nine.calls["resolve"] == 0 and nine.calls["rewrite"] == 1
    assert (nine.out["memory"]["resolver"]["reason"], nine.out["memory"]["resolver"]["detail"]) == (
        "use_rewrite", "stale_pointer")


# ------------------------------------------------------------------------------------------------ fix 1: settle
def _res(**kw):
    base = {"action": "reply", "reason": "clarify", "step": 4, "text": "Please ask the full question.",
            "state_kind": "clarify", "detail": "check_no_link"}
    base.update(kw)
    return R.Resolution(**base)


@pytest.mark.parametrize("res", [
    _res(), _res(detail="check_top_of_what"), _res(detail="check_unknown_field"), _res(detail="unclear_plan"),
    _res(detail="bad_reply"), _res(detail="rewrite_period_lost"),
    _res(reason="unclear_rewrite", status="unclear", state_kind="unclear", text="", detail="model_unclear"),
    _res(reason="call_failed", status="failed", text="", detail="call_failed", error="RuntimeError")])
def test_a_reply_that_only_refuses_goes_to_the_v1_path(res):
    got = R.settle(res)
    assert (got.action, got.reason, got.status, got.text) == ("reply", "use_rewrite", "unclear", "")
    assert got.detail == res.detail and got.info["handed"] == res.reason and got.error == ""


@pytest.mark.parametrize("res", [
    _res(reason="small_talk", detail="hello", state_kind="small_talk"),
    _res(reason="ask_full", status="unclear", detail="ask_full"),
    _res(reason="not_local", status="failed", detail="not_local"),
    _res(reason="resolver_error", status="failed", detail="resolver_error"),
    _res(detail="check_term_reject"), _res(detail="field_removed"), _res(detail="rewrite_filter_lost"),
    _res(detail="rewrite_grouping_lost"),
    _res(detail="confirm_age", pending={"choices": [{"n": 1, "label": "Yes"}, {"n": 2, "label": "No"}]}),
    _res(detail="which_link", pending={"choices": [{"n": 1, "label": "Department"}]}),
    _res(detail="model_unclear", missing=("number", "period")),
    _res(reason="unclear_rewrite", status="unclear", state_kind="unclear", detail="model_unclear", missing=("who",)),
    R.Resolution("new", "new", 3, question="q"), R.Resolution("patch", "patch", 4),
    R.Resolution("about_answer", "about_answer", 4)])
def test_runs_choices_and_the_coded_clarify_stay_as_they_are(res):
    assert R.settle(res) is res


# ------------------------------------------------------------------------------------------------ fix 2 and fix 3
def _job(question, **kw):
    args = {"view": None, "today": TODAY, "profile": None, "strict": None, "max_calls": 8, "max_age": 2,
            "max_tokens": 12000, "shortcuts": True, "charts_on": True, "other_record_types": ()}
    args.update(kw)
    return R._Job(question, [], None, 0, "", **args)


@pytest.mark.parametrize("typed", [
    "list out the team members of Dept One department", "list out the employees working in Dept One team",
    "list out the team members of techsphere department", "how many recruiters are in Dept Two",
    "show the candidate status of Kilo Quill", "Dept Two ke recruiters ki list do", "who is the head of Dept Two",
    "list the interviews of Recruiter C"])
def test_a_complete_question_naming_its_subject_stands_alone(typed):
    assert _job(typed)._stands_alone(typed)


@pytest.mark.parametrize("typed", [
    "okay list out the team members of it", "can you list out the team members of that team", "list its members",
    "only for North America", "show the top 2 of all account types", "Why is Recruiter C lower than Recruiter A?",
    "who had the most interviews in Dept One", "and what about Dept Two?", "same for Dept Two",
    "how many interviews were cancelled", "list out the employees working in techsphere team"])
def test_a_follow_up_or_a_question_with_no_record_of_its_own_does_not(typed):
    assert not _job(typed)._stands_alone(typed)


def test_a_stored_record_the_reader_finds_names_the_subject():
    typed = "list out the employees working in techsphere team"
    assert _job(typed, names_record=lambda text: "techsphere" in text)._stands_alone(typed)
    assert not _job(typed, names_record=lambda text: 1 / 0)._stands_alone(typed)   # a fault names nothing


def test_record_reader_reads_strong_name_spots_only():
    class Tools:
        def spot_values(self, text):
            return [{"strength": "hint", "kind": "name"}, {"strength": "strong", "kind": "picklist"}] + (
                [{"strength": "strong", "kind": "name"}] if "zentrova" in text else [])
    named = R.record_reader(Tools())
    assert named("list the zentrova team") and not named("list the team")
    assert R.record_reader(object()) is None


@pytest.mark.parametrize("typed,points", [
    ("can you list out the team members of that team", True), ("list them", True), ("chart it", True),
    ("unke interviews", True), ("how many joined this month", False), ("same for 2025", False),
    ("and only for Pune", False), ("compare with previous month", False), ("what about Dept One", False)])
def test_the_stale_rule_reads_a_pointer_at_a_thing(typed, points):
    assert R._points_at_a_thing(typed) is points


# ------------------------------------------------------------------------------------------------ fix 4
class _View:
    """The plan view the follow_set check reads: Recruiter__c with two lookups to Department__c."""

    def object(self, name):
        return {"recruiter__c": "Recruiter__c", "department__c": "Department__c",
                "interview__c": "Interview__c"}.get(str(name).casefold())

    def path(self, obj, text):
        from types import SimpleNamespace
        return SimpleNamespace(text=text, refs=[], field=text)

    def lookups(self, obj, target):
        return {("Recruiter__c", "Department__c"): ["Department__c", "Team__c"],
                ("Recruiter__c", "Recruiter__c"): ["Manager__c"],
                ("Interview__c", "Recruiter__c"): ["Recruiter__c"]}.get((obj, target), [])


COUNTED = {"question": "", "terms": {}, "show": {}, "age": 0, "calls": [
    {"role": "side", "tool": "list_records", "args": {"object": "Department__c", "filters": [
        {"field": "Name", "op": "eq", "value": "Dept One"}]}},
    {"role": "main", "tool": "count_records", "args": {"object": "Recruiter__c", "filters": [
        {"field": "Department__c", "op": "eq", "value": "Dept One"}], "period": "2025",
        "date_field": "CreatedDate"}}]}


def _follow(op, plan=COUNTED):
    return Q._op_follow_set(_work(plan), op)


def _work(plan):
    return Q._Work(plan, _View(), ("list them",), TODAY, Q.NO_TERMS)


@pytest.mark.parametrize("op", [{"object": "Recruiter__c"}, {"object": "Recruiter__c", "via_field": "Department__c"},
                                {"object": "recruiter__c", "via_field": "Name"}])
def test_a_follow_to_the_counted_object_lists_the_counted_records(op):
    work = _work(COUNTED)
    assert Q._op_follow_set(work, op) is None
    [main] = work.calls
    assert (main["role"], main["tool"]) == ("main", "list_records")
    assert main["args"] == {"object": "Recruiter__c", "filters": [{"field": "Department__c", "op": "eq",
                                                                   "value": "Dept One"}],
                            "period": "2025", "date_field": "CreatedDate", "limit": 200}
    assert "200 rows" not in Q.plan_line({"calls": work.calls, "show": {}}, today=TODAY)


def test_a_follow_by_a_real_link_and_a_distinct_count_keep_their_rules():
    work = _work(COUNTED)
    assert Q._op_follow_set(work, {"object": "Recruiter__c", "via_field": "Manager__c"}) is None
    assert work.calls[0]["args"]["filters"][0]["field"].startswith("Manager__c.")   # those the counted ones manage
    distinct = json.loads(json.dumps(COUNTED))
    distinct["calls"][1]["args"]["count_distinct"] = "Team__c"
    assert _follow({"object": "Recruiter__c"}, distinct).code == "set_not_supported"
    assert _follow({"object": "Department__c"}).code == "no_link"   # no lookup from Department__c to the recruiters


# ------------------------------------------------------------------------------------------------ old plans
def _state(made_at):
    plan = {"question": "q", "terms": {"keys": [], "text": "q"}, "show": {"chart": False, "type": None, "table": False},
            "age": 0, "calls": [{"role": "main", "tool": "count_records", "args": {"object": "Recruiter__c"},
                                 "nonempty": True}]}
    return {"v": Q.STATE_VERSION, "made_at": made_at, "kb": "", "profile": None, "plan": plan, "pending": None,
            "last": {"kind": "records", "reason": "", "op": None}}


@pytest.mark.parametrize("made_at,expired", [("2026-10-13T09:00:00+05:30", False), ("2026-10-12T23:00:00-04:00", False),
                                             ("2026-10-11T23:59:00+05:30", True), ("2026-09-01T10:00:00+05:30", True),
                                             ("", False), ("not a time", False)])
def test_a_plan_made_before_yesterday_is_never_offered(made_at, expired):
    """Inventory point (a): states have no time limit, and a state stored while memory was in shadow, or days ago,
    became context the moment memory went on. A plan made before the business day before today is now no plan the
    model may patch (the age and gap rules stay as they were)."""
    job = R._Job("list them", [], _state(made_at), 0, "", view=None, today=TODAY, profile=None, strict=None,
                 max_calls=8, max_age=2, max_tokens=12000, shortcuts=True, charts_on=True, other_record_types=())
    assert job.plan is not None
    assert job.expired is expired and job.plan_ok is (not expired) and job.usable is (not expired)
    assert R._made_long_ago({"made_at": made_at}, TODAY) is expired
