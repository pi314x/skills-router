/** Offline tests for the opt-in token ledger (CTX_LEDGER_FILE): what each skill tool records, and what it never does. */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ledgerFromEnv, type LedgerRecorder } from "../src/ledger.js";
import { createMcpServer } from "../src/server.js";
import { SKILLS_DIR, loadSkills, type Catalog } from "../src/skills.js";

interface Line {
  layer: string;
  kind: string;
  sent: number;
  baseline?: number;
  counter: string;
  meta?: Record<string, number | string | boolean>;
}

let skills: Catalog;
beforeAll(() => {
  skills = loadSkills(SKILLS_DIR);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ledgerFile() {
  const dir = mkdtempSync(join(tmpdir(), "skills-router-ledger-"));
  dirs.push(dir);
  const file = join(dir, "ledger.jsonl");
  const ledger = ledgerFromEnv("skills", "heuristic-v1", { CTX_LEDGER_FILE: file, CTX_LEDGER_SESSION: "test-session" });
  const lines = (): Line[] => {
    try {
      return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line);
    } catch {
      return [];
    }
  };
  return { dir, file, ledger, lines };
}

async function connect(ledger: LedgerRecorder | null): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createMcpServer(skills, SKILLS_DIR, ledger).connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return client;
}

describe("the ledger", () => {
  it("records a whole flow so that its saving is the index flow against all procedures inline", async () => {
    const { ledger, lines } = ledgerFile();
    const client = await connect(ledger!);
    await client.callTool({ name: "list_skills", arguments: {} });
    await client.callTool({ name: "route_skill", arguments: { task: "is this alert real or noise?" } });
    await client.callTool({ name: "get_skill", arguments: { name: "triage-alert" } });

    const [index, route, get] = lines();
    expect(lines().map((l) => l.kind)).toEqual(["list_skills", "route_skill", "get_skill"]);
    expect(index).toMatchObject({ layer: "skills", counter: "heuristic-v1", meta: { skills: skills.size } });
    expect(index!.baseline).toBeGreaterThan(index!.sent);
    // The fetched body is already inside the all-inline baseline, and the shortlist is extra work in the flow:
    // both are added cost, so they must reduce the saving rather than fall out of it.
    expect(route!.baseline).toBe(0);
    expect(get!.baseline).toBe(0);
    expect(get!.sent).toBeGreaterThan(0);
    const saved = index!.baseline! - index!.sent - route!.sent - get!.sent;
    expect(saved).toBeLessThan(index!.baseline! - index!.sent);
  });

  it("records an unknown skill name as a call that found nothing", async () => {
    const { ledger, lines } = ledgerFile();
    const client = await connect(ledger!);
    await client.callTool({ name: "get_skill", arguments: { name: "no-such-skill" } });
    expect(lines()[0]).toMatchObject({ kind: "get_skill", meta: { found: false } });
  });

  it("stores no task text, skill name or procedure: only counts and ids", async () => {
    const { file, ledger } = ledgerFile();
    const client = await connect(ledger!);
    await client.callTool({ name: "route_skill", arguments: { task: "is this alert real or noise?" } });
    await client.callTool({ name: "get_skill", arguments: { name: "triage-alert" } });
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain("alert real or noise");
    expect(raw).not.toContain("triage-alert");
  });

  it("never fails a tool call because the ledger cannot be written", async () => {
    const { dir } = ledgerFile();
    const blocker = join(dir, "a-file");
    writeFileSync(blocker, "");
    const ledger = ledgerFromEnv("skills", "heuristic-v1", { CTX_LEDGER_FILE: join(blocker, "ledger.jsonl") });
    const client = await connect(ledger!);
    const result = await client.callTool({ name: "get_skill", arguments: { name: "triage-alert" } });
    expect((result.content as { text: string }[])[0]!.text).toContain("triage-alert");
    expect(ledger?.dropped).toBe(1);
  });

  it("writes nothing when the ledger is off", async () => {
    const client = await connect(null);
    const result = await client.callTool({ name: "list_skills", arguments: {} });
    expect((result.structuredContent as { count: number }).count).toBe(skills.size);
  });
});
