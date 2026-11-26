"""The example catalog in examples/skills — a second, domain-neutral set (GitHub and
Postgres) kept apart from the crypto skills so that adding or editing one cannot steal
the acceptance cases in test_skills.py.  Mirrors ts-mcp-server/test/examples.test.ts."""

from pathlib import Path

import pytest

import skills as sk

EXAMPLES_DIR = Path(__file__).parent.parent.parent / "examples" / "skills"


@pytest.fixture(scope="module")
def catalog():
    return sk.load_skills(EXAMPLES_DIR)


def test_ships_five_that_load_and_validate(catalog):
    assert sorted(catalog) == [
        "diagnose-slow-query", "investigate-ci-failure", "release-notes",
        "review-pull-request", "triage-bug-report",
    ]
    assert sk.validate(catalog) == []


def test_each_names_tools_a_client_must_bring(catalog):
    for s in catalog.values():
        assert s.tools, f"{s.name} references no tools"
        assert not {"list_skills", "route_skill", "get_skill"} & set(s.tools)


@pytest.mark.parametrize("task,expected", [
    ("please review this pull request before we merge it", "review-pull-request"),
    ("triage this bug report, can you reproduce it or is it a duplicate?", "triage-bug-report"),
    ("why is the build failing, is the test flaky?", "investigate-ci-failure"),
    ("draft the release notes for everything merged since the last release", "release-notes"),
    ("this postgres query is slow, what does the explain plan say?", "diagnose-slow-query"),
])
def test_router_picks_the_right_example(catalog, task, expected):
    hits = sk.route(task, catalog, top_k=3)
    assert hits and hits[0][0].name == expected, [(s.name, round(v, 2)) for s, v in hits]


@pytest.mark.parametrize("task", [
    "write me a haiku about autumn",     # "write" in a skill *name* once matched release notes
    "write an email to my landlord",
    "what is the weather in paris",
    "summarize this pdf",
])
def test_router_declines_unrelated_tasks(catalog, task):
    assert sk.route(task, catalog) == []
