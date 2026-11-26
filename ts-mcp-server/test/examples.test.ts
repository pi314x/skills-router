/**
 * The example catalog in examples/skills — a second, domain-neutral set (GitHub and
 * Postgres) kept apart from the crypto skills so that adding or editing one cannot steal
 * the acceptance cases in skills.test.ts.  Mirrors python-mcp-server/tests/test_examples.py.
 */

import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../src/server.js";
import * as sk from "../src/skills.js";

const EXAMPLES_DIR = join(sk.SKILLS_DIR, "..", "examples", "skills");

let catalog: sk.Catalog;
beforeAll(() => {
  catalog = sk.loadSkills(EXAMPLES_DIR);
});

describe("example skills", () => {
  it("ships five that load and validate", () => {
    expect([...catalog.keys()].sort()).toEqual([
      "diagnose-slow-query",
      "investigate-ci-failure",
      "release-notes",
      "review-pull-request",
      "triage-bug-report",
    ]);
    expect(sk.validate(catalog)).toEqual([]);
  });

  it("name the tools a client must bring, and none of this server's own", () => {
    for (const s of catalog.values()) {
      expect(s.tools.length, `${s.name} references no tools`).toBeGreaterThan(0);
      for (const t of TOOL_NAMES) expect(s.tools).not.toContain(t);
    }
  });

  it.each([
    ["please review this pull request before we merge it", "review-pull-request"],
    ["triage this bug report, can you reproduce it or is it a duplicate?", "triage-bug-report"],
    ["why is the build failing, is the test flaky?", "investigate-ci-failure"],
    ["draft the release notes for everything merged since the last release", "release-notes"],
    ["this postgres query is slow, what does the explain plan say?", "diagnose-slow-query"],
  ])("routes %j to %s", (task, expected) => {
    const hits = sk.route(task, catalog, 3);
    expect(hits[0]?.[0].name, JSON.stringify(hits.map(([s, v]) => [s.name, +v.toFixed(2)]))).toBe(expected);
  });

  // "write" in a skill *name* once made a haiku request match the release-notes skill.
  it.each([
    "write me a haiku about autumn",
    "write an email to my landlord",
    "what is the weather in paris",
    "summarize this pdf",
  ])("declines %j", (task) => {
    expect(sk.route(task, catalog)).toEqual([]);
  });
});
