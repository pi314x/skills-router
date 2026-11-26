/**
 * server.ts — an MCP server that serves *skills*, not domain tools.
 *
 * A **tool** is one capability with a JSON schema (`get_radar`, `create_ticket`). A
 * **skill** is the procedure over several of them: which to call, in what order, and how
 * to read the result without fooling yourself. Tool servers are everywhere; the
 * procedure usually lives in a prompt somebody pasted, or nowhere.
 *
 * This server holds the procedures. It exposes exactly three tools:
 *
 *     list_skills()        the index — name + one-line description. Cheap, always affordable.
 *     route_skill(task)    a lexical shortlist for a task string. No model call, no network.
 *     get_skill(name)      the full procedure, once the model has chosen.
 *
 * That split is the whole design — **progressive disclosure**. Only the index sits in
 * context (~150 bytes per skill); a body is fetched when it is wanted.
 *
 * It composes, it does not replace: a skill's `tools:` frontmatter names tools the
 * **client** is expected to have from other MCP servers — this one never calls them.
 * `--check` and `/info` report that as `client_must_serve`.
 *
 *     npm run serve                      # http://127.0.0.1:8001/mcp
 *     npm run check                      # validate, no listener — CI-safe
 *     npm run serve -- --transport stdio # a desktop client spawns us
 *
 * Every tool is a single request/response, so the HTTP transport is stateless: any
 * replica can serve any request, and there is no session to lose.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { ledgerFromEnv, type LedgerRecorder } from "./ledger.js";
import { LEDGER_COUNTER, countTokens } from "./ledger-tokens.js";
import * as skillsMod from "./skills.js";
import type { Catalog } from "./skills.js";

export const SERVER_VERSION = "1.0.0";

/** The only tools this server may ever expose — a domain tool here would mean the layering broke. */
export const TOOL_NAMES = ["list_skills", "route_skill", "get_skill"] as const;

const INSTRUCTIONS =
  "This server holds PROCEDURES, not capabilities. Before acting on anything beyond " +
  "a single lookup, call route_skill(task) (or list_skills) to find the procedure that " +
  "fits, then get_skill(name) to load it, then follow it using the tools your other " +
  "connected servers provide — the skill names them, this server does not serve them. " +
  "If route_skill returns no match, say so and work with the raw tools rather than " +
  "forcing the closest procedure onto the task.";

export interface Config {
  skillsDir: string;
  host: string;
  port: number;
  path: string;
  token: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  logLevel: string;
}

const csvEnv = (env: NodeJS.ProcessEnv, name: string, fallback: string[]): string[] => {
  const parts = (env[name] ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length ? parts : fallback;
};

/**
 * Host/Origin allow-lists for the HTTP transport.
 *
 * MCP's spec calls out DNS-rebinding explicitly: a local server on a known port is
 * reachable from any page the user opens unless Host and Origin are checked. So the
 * defaults are the closed ones, and publishing the server means naming the hostname
 * clients reach it by.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number.parseInt(env.MCP_PORT ?? env.PORT ?? "8001", 10);
  return {
    skillsDir: env.SKILLS_DIR || skillsMod.SKILLS_DIR,
    host: env.MCP_HOST ?? "127.0.0.1",
    port,
    path: env.MCP_PATH ?? "/mcp",
    token: (env.MCP_TOKEN ?? "").trim(),
    allowedHosts: csvEnv(env, "MCP_ALLOWED_HOSTS", [
      "127.0.0.1",
      "localhost",
      `127.0.0.1:${port}`,
      `localhost:${port}`,
    ]),
    allowedOrigins: csvEnv(env, "MCP_ALLOWED_ORIGINS", [
      "http://127.0.0.1",
      "http://localhost",
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
    ]),
    logLevel: (env.MCP_LOG_LEVEL ?? "info").toLowerCase(),
  };
}

/**
 * Load the catalog once at startup: skills change when a human edits a file, not per
 * request.  A malformed file fails loudly here rather than becoming a routing hole
 * nobody can see.  Logged to stderr — under stdio, stdout IS the transport.
 */
export function loadCatalog(dir: string): Catalog {
  try {
    return skillsMod.loadSkills(dir);
  } catch (e) {
    console.error(`[skill-router] no catalog loaded from ${dir}: ${(e as Error).message}`);
    return new Map();
  }
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

const json = (value: unknown): string => JSON.stringify(value, null, 2);

const structured = (value: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: json(value) }],
  structuredContent: value,
});

const textOf = (result: ReturnType<typeof structured>): string => result.content.map((part) => part.text).join("");

const noSuchSkill = (skills: Catalog, name: string) =>
  json({ error: `no such skill: ${name}`, available: [...skills.keys()].sort() });

/** One recorder per process, not per request: the HTTP path builds a server for every request. Off unless CTX_LEDGER_FILE is set. */
const processLedger = ledgerFromEnv("skills", LEDGER_COUNTER) ?? null;

/**
 * A fresh MCP server over `skills` — cheap, so the HTTP path builds one per request. `ledger` is null to switch
 * accounting off (tests do, so a CTX_LEDGER_FILE on the developer's machine never collects test calls).
 */
export function createMcpServer(skills: Catalog, skillsDir: string, ledger: LedgerRecorder | null = processLedger): McpServer {
  const mcp = new McpServer({ name: "skill-router", title: "Skill Router", version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  // list_skills replaces every procedure sitting in the prompt, so it carries that baseline. route_skill and
  // get_skill are extra work inside the same flow (the fetched body is already in the all-inline baseline),
  // so they carry a baseline of 0: their tokens lower the saving instead of vanishing from it.
  const record = (kind: string, text: string, baseline: number, meta?: Record<string, number | boolean>): void => {
    ledger?.record({ kind, sent: countTokens(text), baseline, ...(meta !== undefined && { meta }) });
  };
  const allInline = (): number => [...skills.values()].reduce((sum, s) => sum + countTokens(s.render()), 0);

  // Read-only and local: these tools read a directory of Markdown and nothing else.
  const annotations = { readOnlyHint: true, openWorldHint: false };

  mcp.registerTool(
    "list_skills",
    {
      description:
        "Index of available skills — name, one-line description, and the tools each procedure uses.  Cheap: the whole catalog without any procedure bodies.  Call get_skill(name) for the one you pick.",
      annotations,
    },
    async () => {
      const result = skills.size
        ? structured({
            count: skills.size,
            skills: skillsMod.index(skills),
            next: "call get_skill(name) to load the full procedure before acting",
            note: "the 'tools' each skill lists are served by your OTHER connected MCP servers, not this one",
          })
        : structured({ count: 0, skills: [], hint: `no *.md found in ${skillsDir}` });
      record("list_skills", textOf(result), allInline(), { skills: skills.size });
      return result;
    },
  );

  mcp.registerTool(
    "route_skill",
    {
      description:
        "Shortlist the skills worth considering for a task description (lexical BM25-style match over skill metadata — deterministic, no model call, no network).  Returns an empty list when nothing fits, which means: use the raw tools instead of forcing a skill.",
      inputSchema: { task: z.string(), top_k: z.number().int().default(3) },
      annotations,
    },
    async ({ task, top_k }) => {
      if (!skills.size) {
        const empty = structured({ task, matches: [], hint: `no *.md found in ${skillsDir}` });
        record("route_skill", textOf(empty), 0, { matches: 0 });
        return empty;
      }
      const hits = skillsMod.route(task, skills, Math.max(1, Math.min(top_k, skills.size)));
      const result = structured({
        task,
        matches: hits.map(([s, v]) => ({ name: s.name, score: round3(v), description: s.description, tools: s.tools })),
        note: "a shortlist, not a decision — empty means no skill fits this task",
      });
      record("route_skill", textOf(result), 0, { matches: hits.length });
      return result;
    },
  );

  mcp.registerTool(
    "get_skill",
    {
      description:
        "Full procedure for one skill (the Markdown body from <skills>/<name>.md).  Load exactly the one you picked — loading all of them defeats the point of the index.",
      inputSchema: { name: z.string() },
      annotations,
    },
    async ({ name }) => {
      const s = skills.get(name);
      const text = s ? s.render() : noSuchSkill(skills, name);
      record("get_skill", text, 0, { found: s !== undefined });
      return { content: [{ type: "text" as const, text }] };
    },
  );

  // Resources and prompt — the same catalog, for clients that prefer either shape.

  mcp.registerResource(
    "index",
    "skill://index",
    { description: "The skill index — same payload as list_skills().", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: json({ count: skills.size, skills: skillsMod.index(skills) }) }],
    }),
  );

  mcp.registerResource(
    "skill",
    new ResourceTemplate("skill://{name}", {
      list: async () => ({
        resources: [...skills.values()].map((s) => ({ uri: `skill://${s.name}`, name: s.name, description: s.description, mimeType: "text/markdown" })),
      }),
    }),
    { description: "One skill's full procedure by name (skill://triage-alert).", mimeType: "text/markdown" },
    async (uri, { name }) => {
      const key = decodeURIComponent(String(name));
      const s = skills.get(key);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: s ? s.render() : noSuchSkill(skills, key) }] };
    },
  );

  mcp.registerPrompt(
    "use_skill",
    {
      description: "Route a task to the right skill and run it — the two-stage flow in one prompt.",
      argsSchema: { task: z.string() },
    },
    ({ task }) => {
      const catalog = skills.size ? skillsMod.indexText(skills) : "(no skills installed)";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Task: ${task}\n\nAvailable skills:\n${catalog}\n\n` +
                "Pick the ONE skill whose description matches this task, call get_skill(name) to load " +
                "its full procedure, then follow that procedure using the tools your other connected " +
                "servers provide. If no skill matches, say so and use those tools directly rather than " +
                "forcing the closest one. Ground every claim in a tool result.",
            },
          },
        ],
      };
    },
  );

  return mcp;
}

// ---------------------------------------------------------------------------
// HTTP: the MCP endpoint plus plain routes that are visible without speaking MCP.
// Auth is one shared secret in front of everything — the right size for a
// single-operator deployment.  The MCP spec points multi-tenant remote servers at
// OAuth 2.1 instead.
// ---------------------------------------------------------------------------

const sha256 = (s: string): Buffer => createHash("sha256").update(s).digest();

/** Constant-time on equal-length digests, so neither length nor prefix leaks through timing. */
const tokenMatches = (header: string, token: string): boolean =>
  timingSafeEqual(sha256(header), sha256(`Bearer ${token}`));

const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf-8");
  return raw ? JSON.parse(raw) : undefined;
}

export interface HttpOptions {
  jsonResponse?: boolean;
}

/** The request handler behind `createServer` — exported so tests can bind it to an ephemeral port. */
export function httpHandler(cfg: Config, skills: Catalog, opts: HttpOptions = {}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://placeholder");
      const path = url.pathname.replace(/\/+$/, "") || "/";

      const host = (req.headers.host ?? "").toLowerCase();
      const origin = req.headers.origin;
      if (!cfg.allowedHosts.includes(host)) return sendJson(res, 421, { error: "invalid Host header" });
      if (origin !== undefined && !cfg.allowedOrigins.includes(origin)) return sendJson(res, 403, { error: "invalid Origin header" });

      // /health is exempt so a load balancer does not need the secret to probe.
      if (cfg.token && path !== "/health" && !tokenMatches(req.headers.authorization ?? "", cfg.token)) {
        return sendJson(res, 401, { error: "unauthorized", hint: "send Authorization: Bearer <MCP_TOKEN>" }, { "www-authenticate": 'Bearer realm="skill-router"' });
      }

      if (req.method === "GET" && path === "/health") {
        return sendJson(res, 200, { ok: true, service: "skill-router", skills: skills.size, now: new Date().toISOString() });
      }

      if (req.method === "GET" && path === "/info") {
        return sendJson(res, 200, {
          name: "skill-router",
          version: SERVER_VERSION,
          skills_dir: cfg.skillsDir,
          tools: [...TOOL_NAMES],
          skills: skillsMod.index(skills),
          skill_count: skills.size,
          client_must_serve: clientMustServe(skills),
          note:
            "client_must_serve lists tools the skills reference. This server does NOT " +
            "serve them — connect the MCP server(s) that do, or those procedure steps " +
            "fail silently.",
        });
      }

      if (path === cfg.path.replace(/\/+$/, "")) {
        if (req.method !== "POST") {
          return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)" }, id: null }, { allow: "POST" });
        }
        const body = await readJson(req);
        const mcp = createMcpServer(skills, cfg.skillsDir);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: opts.jsonResponse ?? false });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        return await transport.handleRequest(req, res, body);
      }

      sendJson(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof SyntaxError) return sendJson(res, 400, { error: "invalid JSON body" });
      console.error(`[skill-router] ${(e as Error).stack ?? e}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    }
  };
}

export function httpServer(cfg: Config, skills: Catalog, opts: HttpOptions = {}): Server {
  return createServer(httpHandler(cfg, skills, opts));
}

const clientMustServe = (skills: Catalog): string[] => [...new Set([...skills.values()].flatMap((s) => s.tools))].sort();

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const cfg = configFromEnv(env);
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        host: { type: "string", default: cfg.host },
        port: { type: "string", default: String(cfg.port) },
        transport: { type: "string", default: env.MCP_TRANSPORT ?? "streamable-http" },
        path: { type: "string", default: cfg.path },
        "json-response": { type: "boolean", default: false },
        check: { type: "boolean", default: false },
      },
    }));
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
  if (!["streamable-http", "stdio"].includes(values.transport!)) {
    console.error(`error: --transport must be streamable-http or stdio, got ${JSON.stringify(values.transport)}`);
    return 2;
  }
  const port = Number.parseInt(values.port!, 10);
  if (Number.isNaN(port)) {
    console.error(`error: --port expects an integer, got ${JSON.stringify(values.port)}`);
    return 2;
  }
  // An explicit --port moves the default allow-lists with it, as MCP_PORT does.
  const final = port === cfg.port ? { ...cfg } : configFromEnv({ ...env, MCP_PORT: String(port) });
  final.host = values.host!;
  final.port = port;
  final.path = values.path!;

  const skills = loadCatalog(final.skillsDir);

  if (values.check) {
    const problems = skillsMod.validate(skills);
    const needed = clientMustServe(skills);
    console.log(`skills:    ${skills.size}  (${[...skills.keys()].sort().join(", ") || "-"})`);
    console.log(`tools:     ${TOOL_NAMES.length}`);
    console.log(`index:     ${skillsMod.indexText(skills).length} bytes in context per request`);
    console.log(`client must serve: ${needed.join(", ") || "-"}`);
    for (const p of problems) console.log(`PROBLEM: ${p}`);
    if (!skills.size) {
      console.log(`PROBLEM: empty catalog at ${final.skillsDir}`);
      return 1;
    }
    return problems.length ? 1 : 0;
  }

  if (values.transport === "stdio") {
    // stdout IS the transport here — anything printed to it corrupts the stream.
    await createMcpServer(skills, final.skillsDir).connect(new StdioServerTransport());
    return await new Promise<number>(() => {}); // runs until the client closes stdin
  }

  const auth = final.token ? "bearer token REQUIRED" : "no auth (loopback only — set MCP_TOKEN to publish)";
  const base = `http://${final.host}:${final.port}`;
  console.log(`skill-router ${SERVER_VERSION} — ${skills.size} skills from ${final.skillsDir}`);
  console.log(`  MCP    → ${base}${final.path}  (Streamable HTTP, stateless)`);
  console.log(`  health → ${base}/health`);
  console.log(`  info   → ${base}/info`);
  console.log(`  auth: ${auth}`);
  console.log(`  Inspector: npx @modelcontextprotocol/inspector ${base}${final.path}`);
  const server = httpServer(final, skills, { jsonResponse: values["json-response"] });
  server.listen(final.port, final.host);
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return await new Promise<number>(() => {});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
