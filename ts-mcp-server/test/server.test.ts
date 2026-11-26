/**
 * Offline tests for server.ts — the MCP surface and the HTTP guards around it.
 *
 * Everything binds to loopback on an ephemeral port; nothing leaves the machine.
 */

import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { TOOL_NAMES, configFromEnv, createMcpServer, httpServer, main, type Config } from "../src/server.js";
import { SKILLS_DIR, loadSkills, type Catalog } from "../src/skills.js";

let skills: Catalog;
beforeAll(() => {
  skills = loadSkills(SKILLS_DIR);
});

async function connectInMemory(): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createMcpServer(skills, SKILLS_DIR).connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return client;
}

const text = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text;

describe("MCP surface", () => {
  it("exposes exactly the skill tools", async () => {
    // The server serves procedures, not capabilities.  If a domain tool ever appears
    // here, the layering has broken: it would be wrapping somebody's tools instead of
    // composing with their server.
    const client = await connectInMemory();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it("list_skills returns the index without bodies", async () => {
    const client = await connectInMemory();
    const r = await client.callTool({ name: "list_skills", arguments: {} });
    const body = r.structuredContent as { count: number; skills: { name: string }[] };
    expect(body.count).toBe(skills.size);
    expect(JSON.stringify(body)).not.toContain(skills.get("triage-alert")!.body.trim().split("\n")[0]!);
  });

  it("route_skill shortlists, and honestly returns nothing when no skill fits", async () => {
    const client = await connectInMemory();
    const hit = await client.callTool({ name: "route_skill", arguments: { task: "is this alert real or noise?" } });
    expect((hit.structuredContent as { matches: { name: string }[] }).matches[0]!.name).toBe("triage-alert");

    const miss = await client.callTool({ name: "route_skill", arguments: { task: "book me a flight to berlin" } });
    expect((miss.structuredContent as { matches: unknown[] }).matches).toEqual([]);
  });

  it("route_skill clamps top_k into [1, catalog size]", async () => {
    const client = await connectInMemory();
    const task = "pump radar alert coin score";
    const zero = await client.callTool({ name: "route_skill", arguments: { task, top_k: 0 } });
    expect((zero.structuredContent as { matches: unknown[] }).matches.length).toBeLessThanOrEqual(1);
    const huge = await client.callTool({ name: "route_skill", arguments: { task, top_k: 999 } });
    expect((huge.structuredContent as { matches: unknown[] }).matches.length).toBeLessThanOrEqual(skills.size);
  });

  it("get_skill returns the rendered procedure, or the available names", async () => {
    const client = await connectInMemory();
    const ok = await client.callTool({ name: "get_skill", arguments: { name: "triage-alert" } });
    expect(text(ok)).toBe(skills.get("triage-alert")!.render());

    const bad = JSON.parse(text(await client.callTool({ name: "get_skill", arguments: { name: "nope" } })));
    expect(bad.error).toMatch(/no such skill/);
    expect(bad.available).toEqual([...skills.keys()].sort());
  });

  it("serves the same catalog as resources and a prompt", async () => {
    const client = await connectInMemory();
    const index = await client.readResource({ uri: "skill://index" });
    expect(JSON.parse((index.contents[0] as { text: string }).text).count).toBe(skills.size);

    const one = await client.readResource({ uri: "skill://triage-alert" });
    expect((one.contents[0] as { text: string }).text).toBe(skills.get("triage-alert")!.render());

    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(expect.arrayContaining([...skills.keys()].map((n) => `skill://${n}`)));

    const prompt = await client.getPrompt({ name: "use_skill", arguments: { task: "triage this" } });
    const msg = prompt.messages[0]!.content as { text: string };
    expect(msg.text).toContain("Task: triage this");
    expect(msg.text).toContain("- triage-alert:");
  });
});

// ---------------------------------------------------------------------------

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function send(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers }, (res) => {
      let body = "";
      res.setEncoding("utf-8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

let live: Server | undefined;
afterEach(async () => {
  if (live) await new Promise((r) => live!.close(r));
  live = undefined;
});

async function listen(env: NodeJS.ProcessEnv = {}): Promise<{ port: number; cfg: Config }> {
  const cfg = configFromEnv({ ...env, SKILLS_DIR });
  live = httpServer(cfg, skills, { jsonResponse: true });
  await new Promise<void>((r) => live!.listen(0, "127.0.0.1", r));
  const port = (live.address() as AddressInfo).port;
  cfg.allowedHosts.push(`127.0.0.1:${port}`);
  cfg.allowedOrigins.push(`http://127.0.0.1:${port}`);
  return { port, cfg };
}

describe("HTTP", () => {
  it("answers /health and /info", async () => {
    const { port } = await listen();
    const health = JSON.parse((await send(port, { path: "/health", headers: { host: `127.0.0.1:${port}` } })).body);
    expect(health).toMatchObject({ ok: true, service: "skill-router", skills: skills.size });

    const info = JSON.parse((await send(port, { path: "/info" })).body);
    expect(info.tools.sort()).toEqual([...TOOL_NAMES].sort());
    expect(info.client_must_serve).toContain("get_radar");
    expect(info.client_must_serve).not.toContain("get_skill");
  });

  it("rejects a foreign Host header (DNS rebinding)", async () => {
    const { port } = await listen();
    expect((await send(port, { path: "/health", headers: { host: "evil.example" } })).status).toBe(421);
  });

  it("rejects a foreign Origin header", async () => {
    const { port } = await listen();
    expect((await send(port, { path: "/info", headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await send(port, { path: "/info", headers: { origin: `http://127.0.0.1:${port}` } })).status).toBe(200);
  });

  it("requires the bearer token when MCP_TOKEN is set, except on /health", async () => {
    const { port } = await listen({ MCP_TOKEN: "s3cret" });
    expect((await send(port, { path: "/health" })).status).toBe(200);

    const denied = await send(port, { path: "/info" });
    expect(denied.status).toBe(401);
    expect(denied.headers["www-authenticate"]).toContain("Bearer");
    expect((await send(port, { path: "/info", headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await send(port, { path: "/info", headers: { authorization: "Bearer s3cret" } })).status).toBe(200);
  });

  it("is POST-only on the MCP path, and 404s elsewhere", async () => {
    const { port } = await listen();
    expect((await send(port, { path: "/mcp" })).status).toBe(405);
    expect((await send(port, { path: "/elsewhere" })).status).toBe(404);
  });

  it("returns 400 for a malformed JSON body", async () => {
    const { port } = await listen();
    const r = await send(port, { method: "POST", path: "/mcp", headers: { "content-type": "application/json" }, body: "{nope" });
    expect(r.status).toBe(400);
  });

  it("serves a real MCP client over Streamable HTTP, with auth", async () => {
    const { port } = await listen({ MCP_TOKEN: "s3cret" });
    const client = new Client({ name: "test", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer s3cret" } },
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    const r = await client.callTool({ name: "get_skill", arguments: { name: "hunt-targets" } });
    expect(text(r)).toBe(skills.get("hunt-targets")!.render());
    await client.close();
  });
});

describe("config and CLI", () => {
  it("defaults to the closed allow-lists and follows MCP_PORT", () => {
    const cfg = configFromEnv({ MCP_PORT: "9100" });
    expect(cfg.allowedHosts).toEqual(["127.0.0.1", "localhost", "127.0.0.1:9100", "localhost:9100"]);
    expect(cfg.allowedOrigins).toContain("http://localhost:9100");
    expect(cfg.token).toBe("");
  });

  it("honours MCP_ALLOWED_HOSTS and trims a blank token", () => {
    const cfg = configFromEnv({ MCP_ALLOWED_HOSTS: " a.example , b.example", MCP_TOKEN: "   " });
    expect(cfg.allowedHosts).toEqual(["a.example", "b.example"]);
    expect(cfg.token).toBe("");
  });

  it("--check validates the shipped catalog and exits 0", async () => {
    expect(await main(["--check"], { SKILLS_DIR })).toBe(0);
  });

  it("--check fails on an empty catalog", async () => {
    expect(await main(["--check"], { SKILLS_DIR: SKILLS_DIR + "-does-not-exist" })).toBe(1);
  });

  it("rejects a bad transport", async () => {
    expect(await main(["--transport", "sse"], { SKILLS_DIR })).toBe(2);
  });
});
