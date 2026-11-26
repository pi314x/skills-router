"""Offline tests for the opt-in token ledger (CTX_LEDGER_FILE): what each skill tool records, and what it never does.

skill_server.py needs the MCP SDK at import.  The tool bodies are what is under test, so the three SDK modules it
imports are replaced by stand-ins whose decorators return the function unchanged; nothing else is faked.
"""

import importlib
import json
import sys
import types

import pytest

import ledger as ledger_mod
import ledger_tokens


class _FakeMcpServer:
    def __init__(self, *args, **kwargs):
        pass

    def __getattr__(self, name):
        def factory(*args, **kwargs):
            return lambda fn: fn

        return factory


def _load_server(monkeypatch, env):
    mcpserver = types.ModuleType("mcp.server.mcpserver")
    mcpserver.MCPServer = _FakeMcpServer
    security = types.ModuleType("mcp.server.transport_security")
    security.TransportSecuritySettings = lambda **kwargs: kwargs
    mcp_types = types.ModuleType("mcp_types")
    mcp_types.ToolAnnotations = lambda **kwargs: kwargs
    monkeypatch.setitem(sys.modules, "mcp.server.mcpserver", mcpserver)
    monkeypatch.setitem(sys.modules, "mcp.server.transport_security", security)
    monkeypatch.setitem(sys.modules, "mcp_types", mcp_types)
    monkeypatch.delenv("CTX_LEDGER_FILE", raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delitem(sys.modules, "skill_server", raising=False)
    module = importlib.import_module("skill_server")
    monkeypatch.delitem(sys.modules, "skill_server", raising=False)
    return module


def _lines(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


@pytest.fixture
def served(tmp_path, monkeypatch):
    file = tmp_path / "ledger.jsonl"
    server = _load_server(monkeypatch, {"CTX_LEDGER_FILE": str(file), "CTX_LEDGER_SESSION": "test-session"})
    return server, file


def test_a_whole_flow_records_so_that_its_saving_is_the_index_flow_against_all_procedures_inline(served):
    server, file = served
    server.list_skills()
    server.route_skill("is this alert real or noise?")
    server.get_skill("triage-alert")

    index, route, get = _lines(file)
    assert [line["kind"] for line in _lines(file)] == ["list_skills", "route_skill", "get_skill"]
    assert index["layer"] == "skills" and index["counter"] == "heuristic-v1"
    assert index["meta"]["skills"] == len(server.SKILLS)
    assert index["baseline"] > index["sent"]
    # The fetched body is already inside the all-inline baseline and the shortlist is extra work in the flow:
    # both are added cost, so they must reduce the saving rather than fall out of it.
    assert route["baseline"] == 0 and get["baseline"] == 0
    assert get["sent"] > 0


def test_the_baseline_is_every_procedure_inline(served):
    server, file = served
    server.list_skills()
    expected = sum(ledger_tokens.count_tokens(skill.render()) for skill in server.SKILLS.values())
    assert _lines(file)[0]["baseline"] == expected


def test_an_unknown_skill_name_is_recorded_as_a_call_that_found_nothing(served):
    server, file = served
    server.get_skill("no-such-skill")
    assert _lines(file)[0]["meta"]["found"] is False


def test_no_task_text_skill_name_or_procedure_reaches_the_file(served):
    server, file = served
    server.route_skill("is this alert real or noise?")
    server.get_skill("triage-alert")
    raw = file.read_text(encoding="utf-8")
    assert "alert real or noise" not in raw
    assert "triage-alert" not in raw


def test_a_tool_call_survives_a_ledger_that_cannot_be_written(tmp_path, monkeypatch):
    blocker = tmp_path / "a-file"
    blocker.write_text("")
    server = _load_server(monkeypatch, {"CTX_LEDGER_FILE": str(blocker / "ledger.jsonl")})
    assert "triage-alert" in server.get_skill("triage-alert")
    assert server._LEDGER.dropped == 1


def test_nothing_is_recorded_when_the_ledger_is_off(monkeypatch):
    server = _load_server(monkeypatch, {})
    assert server._LEDGER is None
    assert server.list_skills()["count"] == len(server.SKILLS)


# The writer itself, without the server.


def test_the_writer_replaces_ids_that_are_not_valid_ids():
    recorder = ledger_mod.ledger_from_env(
        "skills", "heuristic-v1", {"CTX_LEDGER_FILE": "x.jsonl", "CTX_LEDGER_SESSION": "C:\\Users\\someone", "CTX_LEDGER_TASK": "fix the login bug"}
    )
    assert recorder._session.startswith("p-") and len(recorder._session) == 10
    assert recorder._task is None


def test_the_writer_drops_what_it_cannot_write_validly_and_counts_it(tmp_path):
    recorder = ledger_mod.ledger_from_env("skills", "heuristic-v1", {"CTX_LEDGER_FILE": str(tmp_path / "l.jsonl")})
    recorder.record("has spaces", 1)
    recorder.record("route", -5)
    recorder.record("route", float("nan"))
    recorder.record("route", True)
    recorder.record("route", 1, baseline=float("inf"))
    assert recorder.dropped == 5
    assert not (tmp_path / "l.jsonl").exists()


def test_the_writer_cuts_long_meta_and_leaves_out_objects_and_bad_keys(tmp_path):
    path = tmp_path / "l.jsonl"
    recorder = ledger_mod.ledger_from_env("skills", "heuristic-v1", {"CTX_LEDGER_FILE": str(path)})
    meta = {"ok": "x" * 500, "bad key": 1, "nested": {"secret": "task text"}, "n": 3}
    meta.update({f"k{i}": i for i in range(20)})
    recorder.record("route", 1, meta=meta)
    written = _lines(path)[0]["meta"]
    assert len(written["ok"]) == 128
    assert "bad key" not in written and "nested" not in written
    assert len(written) <= 12


def test_the_writer_drops_a_line_over_the_size_cap(tmp_path):
    path = tmp_path / "l.jsonl"
    recorder = ledger_mod.ledger_from_env("skills", "heuristic-v1", {"CTX_LEDGER_FILE": str(path)})
    recorder.record("route", 1, meta={f"k{i}": "€" * 128 for i in range(12)})
    assert recorder.dropped == 1 and not path.exists()


def test_the_writer_rounds_half_up_as_the_typescript_one_does(tmp_path):
    path = tmp_path / "l.jsonl"
    recorder = ledger_mod.ledger_from_env("skills", "heuristic-v1", {"CTX_LEDGER_FILE": str(path)})
    recorder.record("route", 0.5)
    recorder.record("route", 2.5)
    assert [line["sent"] for line in _lines(path)] == [1, 3]


def test_the_ledger_is_off_without_a_file():
    assert ledger_mod.ledger_from_env("skills", "heuristic-v1", {}) is None
    assert ledger_mod.ledger_from_env("skills", "heuristic-v1", {"CTX_LEDGER_FILE": ""}) is None
