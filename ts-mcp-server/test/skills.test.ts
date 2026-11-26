/**
 * Offline tests for skills.ts — the skill registry and its lexical router.
 *
 * No network, no LLM, no MCP: the whole point of keeping the router lexical is that
 * routing quality is testable for free.  The routing cases below are the acceptance
 * criteria — if a new skill steals one of them, that is a real regression, not a
 * flaky test.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import * as sk from "../src/skills.js";
import { TOOL_NAMES } from "../src/server.js";

let catalog: sk.Catalog;
beforeAll(() => {
  catalog = sk.loadSkills(sk.SKILLS_DIR);
});

describe("loading", () => {
  it("ships skills and all of them load", () => {
    expect(catalog.size).toBeGreaterThanOrEqual(5);
    for (const [name, s] of catalog) {
      expect(s.name).toBe(name);
      expect(s.description.trim()).not.toBe("");
      expect(s.body.trim()).not.toBe("");
    }
  });

  it("has no validation problems", () => {
    expect(sk.validate(catalog)).toEqual([]);
  });

  it("referenced tools are documented, not served", () => {
    // Skills reference tools a CLIENT must have from its other MCP servers, so the
    // layering holds only while none of them is served here.
    const needed = new Set([...catalog.values()].flatMap((s) => s.tools));
    expect(needed.size).toBeGreaterThan(0);
    for (const t of TOOL_NAMES) expect(needed.has(t)).toBe(false);
    for (const s of catalog.values()) expect(s.tools.length, `${s.name} references no tools`).toBeGreaterThan(0);
  });

  it("requires a name and a description", () => {
    expect(() => sk.parseSkill("no frontmatter here")).toThrow();
    expect(() => sk.parseSkill("---\nname: x\n---\nbody")).toThrow(); // no description
    expect(() => sk.parseSkill("---\nname: x\ndescription: y\nbody")).toThrow(); // unterminated
  });

  it("parses lists and body", () => {
    const s = sk.parseSkill(
      "---\nname: demo\ndescription: A demo.\nkeywords: alpha, beta\n" +
        "tools: get_radar, get_weights\n---\nthe procedure\n",
    );
    expect(s.keywords).toEqual(["alpha", "beta"]);
    expect(s.tools).toEqual(["get_radar", "get_weights"]);
    expect(s.body.trim()).toBe("the procedure");
  });

  it("parses CRLF files", () => {
    const s = sk.parseSkill("---\r\nname: crlf\r\ndescription: d\r\nkeywords: a, b\r\n---\r\nbody\r\n");
    expect(s.name).toBe("crlf");
    expect(s.keywords).toEqual(["a", "b"]);
    expect(s.body.trim()).toBe("body");
  });

  it("rejects duplicate names", () => {
    const dir = mkdtempSync(join(tmpdir(), "skills-"));
    const body = "---\nname: dup\ndescription: d\n---\nx\n";
    writeFileSync(join(dir, "a.md"), body);
    writeFileSync(join(dir, "b.md"), body);
    expect(() => sk.loadSkills(dir)).toThrow(/duplicate/);
  });

  it("flags an unknown tool", () => {
    const s = sk.parseSkill("---\nname: d\ndescription: d\ntools: no_such_tool\n---\nx\n");
    const problems = sk.validate(new Map([["d", s]]), ["get_radar"]);
    expect(problems.some((p) => p.includes("no_such_tool"))).toBe(true);
  });
});

describe("progressive disclosure", () => {
  it("keeps bodies out of the index", () => {
    // The index sits in context on every request — if bodies leak into it,
    // progressive disclosure has quietly stopped happening.
    const blob = sk.indexText(catalog);
    for (const s of catalog.values()) {
      expect(blob).toContain(s.description);
      expect(blob).not.toContain(s.body.trim().split("\n")[0]!);
    }
    expect(blob.length).toBeLessThan(1200); // ~1 line per skill, not one page per skill
  });

  it("renders the body and the tools", () => {
    const s = catalog.get("triage-alert")!;
    const out = s.render();
    expect(out).toContain("get_radar");
    expect(out).toContain(s.description);
    expect(out).toContain(s.body.trim().split("\n")[0]!);
  });
});

describe("routing", () => {
  it.each([
    ["BTSUSDT just alerted at score 6.2 — is it real or noise?", "triage-alert"],
    ["which low-cap coin is likeliest to get pumped tomorrow?", "hunt-targets"],
    ["someone posted 'get ready, pump in 5 min on binance'", "triage-telegram"],
    ["should I buy this with 500 usdt, what size and stop?", "check-tradeability"],
    ["did we see last night's pump coming, what was the lead?", "pump-postmortem"],
    ["too many false alerts this week — retrain the weights?", "tune-detector"],
  ])("picks the right skill for %j", (task, expected) => {
    const hits = sk.route(task, catalog, 3);
    expect(hits.length, `router returned nothing for ${task}`).toBeGreaterThan(0);
    expect(hits[0]![0].name, JSON.stringify(hits.map(([s, v]) => [s.name, +v.toFixed(2)]))).toBe(expected);
  });

  // An honest empty result: forcing the least-bad procedure onto an unrelated task
  // is how a router produces confident nonsense.
  it.each([
    "what is the weather in paris",
    "explain the python garbage collector",
    "book me a flight to berlin",
    "summarize this pdf",
  ])("declines %j", (task) => {
    expect(sk.route(task, catalog)).toEqual([]);
  });

  it("ignores skill bodies", () => {
    expect(Object.keys(sk.FIELD_WEIGHTS)).not.toContain("body");
    const s = sk.parseSkill(
      "---\nname: narrow\ndescription: Only about widgets.\n---\n" +
        "This body mentions kangaroos at length. kangaroos kangaroos.\n",
    );
    expect(sk.route("kangaroos", new Map([["narrow", s]]))).toEqual([]);
  });

  it("is deterministic and ordered", () => {
    const run = () => sk.route("radar alert triage", catalog, 6).map(([s, v]) => [s.name, +v.toFixed(6)] as const);
    const a = run();
    expect(run()).toEqual(a);
    const scores = a.map(([, v]) => v);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
  });

  it("bounds the shortlist by top_k", () => {
    expect(sk.route("pump radar alert coin score", catalog, 2).length).toBeLessThanOrEqual(2);
  });

  it("matches nothing for an empty query", () => {
    expect(sk.route("", catalog)).toEqual([]);
    expect(sk.route("the and of to", catalog)).toEqual([]); // stopwords only
  });

  it("scores the README's near-tie example the same as the Python router", () => {
    // README, "The routing ladder": 1.733 vs 1.723 for this task, and "noise" flips it to 4.03.
    const near = new Map(sk.route("a coin alerted at 6.2 — real?", catalog, 6).map(([s, v]) => [s.name, v]));
    expect(near.get("hunt-targets")).toBeCloseTo(1.733, 3);
    expect(near.get("triage-alert")).toBeCloseTo(1.723, 3);
    const flipped = sk.route("a coin alerted at 6.2 — real noise?", catalog, 6);
    expect(flipped[0]![0].name).toBe("triage-alert");
    expect(flipped[0]![1]).toBeCloseTo(4.03, 2);
  });
});
