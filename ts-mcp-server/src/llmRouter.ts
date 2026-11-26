/**
 * llmRouter.ts — drive a skill-router catalog from Claude, OpenAI, OpenRouter or Gemini.
 *
 * The reference client for this project, and the thing that proves the design is
 * provider-neutral: MCP is the registry, and the only vendor-specific code is the few
 * lines translating tool schemas and results between the MCP shape and each vendor's.
 *
 * It connects to **one or more** MCP servers and merges their catalogs — that is the
 * point. skill-router serves the procedures; your domain servers serve the capabilities
 * the procedures call for. Neither knows about the other; the client is where they meet.
 *
 * Three routing strategies (`--routing`), cheapest first:
 *
 *   prefilter  The server's lexical matcher picks before the model runs, and the chosen
 *              procedure is preloaded into the system prompt. No model call spent on
 *              routing at all. Best when the task string is descriptive.
 *   model      The skill *index* (one line each) goes in the system prompt; the model
 *              calls get_skill(name) for the one it wants. Progressive disclosure — the
 *              default, and the one that scales as the catalog grows.
 *   none       Raw tools, no skills. The baseline to compare the others against.
 *
 * `--compare-routing` runs the same task under all three, same fleet and provider, and
 * prints a token table.
 *
 * Two Claude-only transports (`--mode`):
 *
 *   local      We are the MCP client and run the tool loop ourselves. Works on every
 *              provider.
 *   connector  Claude connects to the MCP URLs itself (`mcp_servers` + `mcp_toolset`).
 *              Add --tool-search and the server-side BM25 tool search loads schemas on
 *              demand too, so even the tool list stops costing context.
 *
 * Requires a running server (`npm run serve`). Gated behind USE_AI — this is the only
 * file here that spends money, so it stays off until you opt in.
 *
 *     export USE_AI=true ANTHROPIC_API_KEY=...
 *     npm run ask -- "a coin just alerted at 6.2 — real or noise?"
 *     npm run ask -- --mcp-url http://127.0.0.1:8001/mcp --mcp-url http://127.0.0.1:9000/mcp "..."
 *     npm run ask -- --provider openai --routing prefilter "..."
 *     npm run ask -- --provider openrouter "..."    # OPENROUTER_API_KEY
 *     npm run ask -- --compare-routing "..."        # model vs prefilter vs none
 *     npm run ask -- --provider gemini "..."        # GEMINI_API_KEY, via Gemini's OpenAI-compat endpoint
 */

import "dotenv/config";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type Json = Record<string, unknown>;

const csv = (raw: string | undefined, fallback: string[]): string[] => {
  const parts = (raw ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  return parts.length ? parts : fallback;
};

/** Mutable so tests can override a model the way a user would with an env var. */
export const config = {
  defaultMcpUrls: csv(process.env.MCP_URLS, ["http://127.0.0.1:8001/mcp"]),
  mcpToken: (process.env.MCP_TOKEN ?? "").trim(),
  claudeModel: process.env.CLAUDE_MODEL ?? "claude-opus-5",
  openaiModel: process.env.OPENAI_MODEL ?? "gpt-4.1",
  openrouterModel: process.env.OPENROUTER_MODEL ?? "openai/gpt-4o-mini",
  openrouterBaseUrl: process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
  geminiModel: process.env.GEMINI_MODEL ?? "gemini-flash-latest",
  geminiBaseUrl: process.env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai/",
};

export type Provider = "claude" | "openai" | "openrouter" | "gemini";
export type Routing = "model" | "prefilter" | "none";
export type Mode = "local" | "connector";

export const PROVIDERS: readonly Provider[] = ["claude", "openai", "openrouter", "gemini"];
export const ROUTING_STRATEGIES: readonly Routing[] = ["model", "prefilter", "none"];

/**
 * Gateways we pass an explicit key to.  Claude and OpenAI are absent on purpose:
 * their SDKs read their own env var and raise their own error when it is missing.
 */
export const PROVIDER_KEYS: Partial<Record<Provider, string>> = {
  openrouter: "OPENROUTER_API_KEY",
  gemini: "GEMINI_API_KEY",
};

/**
 * The skill-routing tools are meta: they describe the catalog rather than the market.
 * Kept out of any deferred-loading set, because they are the entry point to everything
 * else — defer them and the model has no way to discover that skills exist.
 */
export const META_TOOLS: readonly string[] = ["list_skills", "route_skill", "get_skill"];

export const SYSTEM_BASE =
  "You are an agent driving a set of MCP tools.\n" +
  "Ground every claim in a tool result: never invent a value, an identifier or a statistic.\n" +
  "If the tools do not support a claim, say what is missing instead of filling the gap.\n" +
  "A skill's procedure is authoritative about HOW to interpret what the tools return — " +
  "follow it rather than substituting your own judgement about what the numbers mean.";

/**
 * Opt-in switch — no LLM call happens without it.
 *
 * Everything else in this project is free and offline; this file is the one that
 * bills. An explicit flag beats discovering that from an invoice.
 */
export function aiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "yes", "on"].includes((env.USE_AI ?? "false").trim().toLowerCase());
}

/** The gateway's API key, or '' when unset.  main() rejects the empty case before anything connects. */
export function apiKeyFor(provider: Provider, env: NodeJS.ProcessEnv = process.env): string {
  const name = PROVIDER_KEYS[provider];
  return name ? (env[name] ?? "").trim() : "";
}

// ---------------------------------------------------------------------------
// MCP side — one connection, one tool catalog, every provider reads from it
// ---------------------------------------------------------------------------

/** A provider-neutral tool: exactly what MCP hands us, before translation. */
export class ToolSpec {
  readonly description: string;
  readonly schema: Json;

  constructor(
    readonly name: string,
    description: string | undefined,
    schema?: Json | null,
  ) {
    this.description = description ?? "";
    this.schema = schema && Object.keys(schema).length ? schema : { type: "object", properties: {} };
  }
}

export interface ToolResult {
  structuredContent?: unknown;
  content?: unknown[];
  isError?: boolean;
}

/** The slice of an MCP client this file uses — the SDK's `Client` satisfies it, and so can a test fake. */
export interface McpSession {
  listTools(): Promise<{ tools: { name: string; description?: string; inputSchema?: Json }[] }>;
  callTool(params: { name: string; arguments?: Json }): Promise<unknown>;
  getServerVersion?(): { name: string; version: string } | undefined;
}

/**
 * Call an MCP tool and return text for the model.
 *
 * Prefers `structuredContent` (present on every tool here but get_skill) over the text
 * blocks, so the model sees canonical JSON rather than whatever the server chose to render.
 *
 * Tool errors come back as text rather than thrown: the model handles "that file does
 * not exist yet" far better than the loop does, and a thrown exception loses the
 * turn's work.
 */
export async function callTool(session: McpSession, name: string, args: Json = {}): Promise<string> {
  let result: ToolResult;
  try {
    result = (await session.callTool({ name, arguments: args })) as ToolResult;
  } catch (e) {
    const err = e as Error;
    return JSON.stringify({ error: `${err.name}: ${err.message}`, tool: name });
  }

  if (result.structuredContent != null) return JSON.stringify(result.structuredContent, null, 2);
  const parts = (result.content ?? []).map((b) => {
    const text = (b as { text?: unknown }).text;
    return typeof text === "string" ? text : JSON.stringify(b);
  });
  const body = parts.length ? parts.join("\n") : JSON.stringify({ ok: true, tool: name, content: [] });
  if (result.isError) return JSON.stringify({ error: "tool reported failure", tool: name, detail: body });
  return body;
}

/**
 * Several MCP servers presented to the model as one tool catalog.
 *
 * skill-router serves the procedures; the domain servers serve the capabilities those
 * procedures call for. Neither knows about the other — this is where they meet, which
 * is the whole reason the skill layer is its own server rather than a wrapper around
 * somebody's tools.
 *
 * Tool names are assumed unique across servers. On a collision the first server listed
 * wins and the loser is reported once at startup rather than silently shadowed: a model
 * calling what it thinks is your `search` and reaching someone else's is the kind of
 * bug that looks like a bad answer, not a routing fault.
 */
export class Fleet {
  readonly sessions: McpSession[] = [];
  readonly owner = new Map<string, McpSession>();
  readonly specs: ToolSpec[] = [];
  readonly collisions: string[] = [];

  async add(session: McpSession): Promise<void> {
    this.sessions.push(session);
    const { tools } = await session.listTools();
    for (const t of tools) {
      if (this.owner.has(t.name)) {
        this.collisions.push(t.name);
        continue;
      }
      this.owner.set(t.name, session);
      this.specs.push(new ToolSpec(t.name, t.description, t.inputSchema));
    }
  }

  /** The session serving the skill tools, or undefined if no server offers them. */
  get skillSession(): McpSession | undefined {
    return this.owner.get("route_skill") ?? this.owner.get("list_skills");
  }

  async call(name: string, args: Json): Promise<string> {
    const session = this.owner.get(name);
    if (!session) {
      // The model asked for something no connected server offers. Telling it so beats
      // an exception: it can pick another tool, or say what is missing.
      return JSON.stringify({ error: `no connected server serves tool '${name}'`, available: [...this.owner.keys()].sort() });
    }
    return callTool(session, name, args);
  }
}

export class ConnectError extends Error {}

export interface Connection {
  fleet: Fleet;
  close(): Promise<void>;
}

/**
 * Open every server in `urls` and present them as one Fleet.
 *
 * Every session is closed in reverse order by `close()`, and the ones already open are
 * closed if a later one fails to connect.
 */
export async function connect(urls: string[]): Promise<Connection> {
  const fleet = new Fleet();
  const clients: Client[] = [];
  const close = async () => {
    for (const c of clients.reverse()) await c.close().catch(() => undefined);
  };
  for (const url of urls) {
    const client = new Client({ name: "skill-router-llm", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(url),
      config.mcpToken ? { requestInit: { headers: { Authorization: `Bearer ${config.mcpToken}` } } } : undefined,
    );
    try {
      await client.connect(transport);
      clients.push(client);
      await fleet.add(client as McpSession);
    } catch (e) {
      await close();
      const err = e as Error;
      throw new ConnectError(`cannot reach MCP server ${url}: ${err.name}: ${err.message}`);
    }
  }
  return { fleet, close };
}

/**
 * Assemble the system prompt for the chosen routing strategy.
 *
 * Returns [systemPrompt, preloadedSkillName].  This is where the three strategies
 * actually differ — the agent loop below is identical for all of them.
 */
export async function buildSystemPrompt(fleet: Fleet, task: string, routing: Routing): Promise<[string, string | undefined]> {
  if (routing === "none") return [SYSTEM_BASE, undefined];

  const session = fleet.skillSession;
  if (!session) {
    // No skill server connected. Say so rather than pretending to route: a routing
    // strategy that silently degrades to "none" hides a misconfigured --mcp-url.
    return [SYSTEM_BASE + "\n\nNo skill server is connected, so no procedures are available — work from the tools directly.", undefined];
  }

  if (routing === "prefilter") {
    // Cheapest route: the server's lexical matcher picks before the model runs, so the
    // procedure is already in context on the very first request. No skill discovery
    // turn, no get_skill round trip.
    const shortlist = JSON.parse(await callTool(session, "route_skill", { task, top_k: 1 })) as { matches?: { name: string }[] };
    const matches = shortlist.matches ?? [];
    if (!matches.length) {
      // An honest miss. Forcing the least-bad procedure onto an unrelated task is
      // worse than having none, so fall through to raw tools.
      return [SYSTEM_BASE + "\n\nNo skill matches this task — use the tools directly.", undefined];
    }
    const name = matches[0]!.name;
    const body = await callTool(session, "get_skill", { name });
    return [
      `${SYSTEM_BASE}\n\nFollow this procedure for the task:\n\n${body}\n\n` +
        "If the task turns out not to fit this procedure, say so and call list_skills.",
      name,
    ];
  }

  // routing === "model": progressive disclosure. Only the index is in context; the
  // model spends one tool call to load the body of whichever skill it picks.
  const catalog = JSON.parse(await callTool(session, "list_skills", {})) as { skills?: { name: string; description: string }[] };
  const lines = (catalog.skills ?? []).map((s) => `- ${s.name}: ${s.description}`).join("\n");
  return [
    `${SYSTEM_BASE}\n\nAvailable skills (procedures, not tools):\n${lines}\n\n` +
      "Pick the ONE whose description matches the task and call get_skill(name) to load its " +
      "full procedure BEFORE calling any data tool, then follow it. If none matches, say so " +
      "and use the data tools directly.",
    undefined,
  ];
}

// ---------------------------------------------------------------------------
// Provider adapters — the only vendor-specific code in this file
// ---------------------------------------------------------------------------

/**
 * MCP schema -> Anthropic tool.  `input_schema`, flat.
 *
 * With defer=true the data tools are marked `defer_loading` so their schemas load only
 * when the server-side tool search pulls them in; the meta tools stay eager because at
 * least one tool must be, and because they are the way in.
 */
export function toAnthropicTools(specs: readonly ToolSpec[], defer = false): Json[] {
  return specs.map((s) => {
    const tool: Json = { name: s.name, description: s.description, input_schema: s.schema };
    if (defer && !META_TOOLS.includes(s.name)) tool.defer_loading = true;
    return tool;
  });
}

/** MCP schema -> OpenAI function tool.  `parameters`, nested under `function`. */
export function toOpenAITools(specs: readonly ToolSpec[]): Json[] {
  return specs.map((s) => ({ type: "function", function: { name: s.name, description: s.description, parameters: s.schema } }));
}

/**
 * (input, output) from whatever usage object a provider returned.
 *
 * Anthropic counts cache hits separately from `input_tokens`, so they are added back:
 * all three are prompt tokens that were sent, which is the number a routing-cost
 * comparison is about.  The OpenAI shape already folds them into `prompt_tokens`.  A
 * gateway that reports no usage at all — some do — counts as zero rather than failing
 * a run that otherwise succeeded.
 */
export function tokenCounts(usage: unknown): [number, number] {
  if (usage == null) return [0, 0];
  const u = usage as Record<string, unknown>;
  const field = (name: string): number => Number(u[name] ?? 0) || 0;

  if (u.prompt_tokens != null) return [field("prompt_tokens"), field("completion_tokens")];
  return [field("input_tokens") + field("cache_read_input_tokens") + field("cache_creation_input_tokens"), field("output_tokens")];
}

/**
 * What a run spent, accumulated across turns and providers.
 *
 * The point of the three routing strategies is that they cost different amounts of
 * context; without a counter that claim is untested folklore, so every loop below
 * records each response here and `run()` prints the total.
 */
export class Usage {
  input = 0;
  output = 0;
  turns = 0;

  record(resp: unknown, turn: number, verbose: boolean): void {
    const [gotIn, gotOut] = tokenCounts((resp as { usage?: unknown } | null)?.usage);
    this.input += gotIn;
    this.output += gotOut;
    this.turns += 1;
    if (verbose) console.error(`  [${turn}] tokens in=${gotIn} out=${gotOut}`);
  }

  report(routing: string): string {
    return `tokens: in=${this.input} out=${this.output} total=${this.input + this.output} turns=${this.turns} routing=${routing}`;
  }
}

interface LoopOptions {
  usage: Usage;
  maxTurns: number;
  verbose: boolean;
}

interface ClaudeOptions extends LoopOptions {
  toolSearch: boolean;
}

const stoppedMessage = (maxTurns: number): string => `(stopped after ${maxTurns} turns without a final answer)`;

const clip = (value: unknown): string => JSON.stringify(value).slice(0, 120);

// The SDK's static types lag the API for adaptive thinking, tool search and the MCP
// connector, so request bodies are built as plain objects and cast at the call.
type Create<P, R> = (params: P) => Promise<R>;

interface AnthropicBlock {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
}
interface AnthropicResponse {
  stop_reason: string | null;
  content: AnthropicBlock[];
  usage?: unknown;
}

const textOf = (content: AnthropicBlock[]): string => content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");

/** Manual agentic loop on the Messages API (we own the MCP transport). */
export async function runClaude(fleet: Fleet, specs: readonly ToolSpec[], system: string, task: string, opts: ClaudeOptions): Promise<string> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();
  const create = client.messages.create.bind(client.messages) as unknown as Create<Json, AnthropicResponse>;

  const tools: Json[] = toAnthropicTools(specs, opts.toolSearch);
  if (opts.toolSearch) {
    // Server-side routing over the tool set, the same idea as route_skill one level
    // down: schemas are appended as they are needed instead of all upfront.
    tools.push({ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" });
  }

  const messages: Json[] = [{ role: "user", content: task }];
  for (let turn = 0; turn < opts.maxTurns; turn++) {
    const resp = await create({
      model: config.claudeModel,
      max_tokens: 16000,
      system,
      tools,
      thinking: { type: "adaptive" },
      messages,
    });
    // Before the pause_turn check: a paused turn was still generated and billed.
    opts.usage.record(resp, turn, opts.verbose);
    if (resp.stop_reason === "pause_turn") {
      // A server-side tool ran long; re-send to let it continue.
      messages.push({ role: "assistant", content: resp.content });
      continue;
    }

    const calls = resp.content.filter((b) => b.type === "tool_use");
    if (!calls.length) return textOf(resp.content);

    messages.push({ role: "assistant", content: resp.content });
    const results: Json[] = [];
    for (const c of calls) {
      if (opts.verbose) console.error(`  [${turn}] ${c.name}(${clip(c.input)})`);
      results.push({ type: "tool_result", tool_use_id: c.id, content: await fleet.call(c.name!, (c.input ?? {}) as Json) });
    }
    // All results in ONE user message — splitting them teaches the model to stop
    // calling tools in parallel.
    messages.push({ role: "user", content: results });
  }
  return stoppedMessage(opts.maxTurns);
}

/**
 * No loop, no MCP client: Claude connects to the MCP servers itself.
 *
 * Two things bite here. `mcp_servers` alone is a validation error — the matching
 * `mcp_toolset` entry in `tools` is the half people forget, one per server. And the URLs
 * must be reachable from Anthropic's side, so `127.0.0.1` will not do; this mode needs
 * the servers actually published.
 */
export async function runClaudeConnector(mcpUrls: string[], system: string, task: string, opts: ClaudeOptions): Promise<string> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();
  const create = client.beta.messages.create.bind(client.beta.messages) as unknown as Create<Json, AnthropicResponse>;

  const servers = mcpUrls.map((url, i) => ({ type: "url", url, name: `mcp-${i}` }));
  const tools: Json[] = servers.map((s) => ({ type: "mcp_toolset", mcp_server_name: s.name }));
  if (opts.toolSearch) tools.push({ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" });

  const messages: Json[] = [{ role: "user", content: task }];
  for (let turn = 0; turn < opts.maxTurns; turn++) {
    const resp = await create({
      betas: ["mcp-client-2025-11-20"],
      model: config.claudeModel,
      max_tokens: 16000,
      system,
      mcp_servers: servers,
      tools,
      thinking: { type: "adaptive" },
      messages,
    });
    opts.usage.record(resp, turn, opts.verbose);
    if (resp.stop_reason !== "pause_turn") return textOf(resp.content);
    if (opts.verbose) console.error("  [connector] pause_turn — resuming");
    messages.push({ role: "assistant", content: resp.content });
  }
  return stoppedMessage(opts.maxTurns);
}

interface OpenAIToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments?: string };
}
interface OpenAIResponse {
  choices: { message: { content?: string | null; tool_calls?: OpenAIToolCall[] | null } }[];
  usage?: unknown;
}

/** pydantic's `exclude_none`, which the assistant message needs before it is replayed: gateways reject `refusal: null` and friends. */
const dropNull = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(dropNull)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => x != null).map(([k, x]) => [k, dropNull(x)]))
      : v;

interface OpenAIOptions extends LoopOptions {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

/**
 * The same loop in OpenAI's shapes: tool_calls out, role='tool' messages back.
 *
 * Also drives OpenRouter and Gemini, which speak the identical Chat Completions API —
 * only the base URL, API key and model string differ, so there is nothing
 * provider-specific to write beyond the wrappers supplying those three.
 */
export async function runOpenAI(fleet: Fleet, specs: readonly ToolSpec[], system: string, task: string, opts: OpenAIOptions): Promise<string> {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({ baseURL: opts.baseUrl, apiKey: opts.apiKey });
  const create = client.chat.completions.create.bind(client.chat.completions) as unknown as Create<Json, OpenAIResponse>;

  const tools = toOpenAITools(specs);
  const messages: Json[] = [
    { role: "system", content: system },
    { role: "user", content: task },
  ];
  for (let turn = 0; turn < opts.maxTurns; turn++) {
    const resp = await create({ model: opts.model ?? config.openaiModel, messages, tools });
    opts.usage.record(resp, turn, opts.verbose);
    const msg = resp.choices[0]!.message;
    if (!msg.tool_calls?.length) return msg.content ?? "";

    messages.push(dropNull(msg) as Json);
    for (const tc of msg.tool_calls) {
      let args: Json;
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Json;
      } catch {
        // Escaping differs between models; never string-match the raw payload.
        args = {};
      }
      if (opts.verbose) console.error(`  [${turn}] ${tc.function.name}(${clip(args)})`);
      messages.push({ role: "tool", tool_call_id: tc.id, content: await fleet.call(tc.function.name, args) });
    }
  }
  return stoppedMessage(opts.maxTurns);
}

/**
 * OpenRouter over the OpenAI Chat Completions shape — one gateway, many models.
 *
 * `OPENROUTER_MODEL` picks which upstream model OpenRouter routes the request to (e.g.
 * `anthropic/claude-opus-5`, `openai/gpt-4o-mini`) — see https://openrouter.ai/models.
 */
export function runOpenRouter(fleet: Fleet, specs: readonly ToolSpec[], system: string, task: string, opts: LoopOptions): Promise<string> {
  return runOpenAI(fleet, specs, system, task, { ...opts, model: config.openrouterModel, baseUrl: config.openrouterBaseUrl, apiKey: apiKeyFor("openrouter") });
}

/**
 * Gemini over its OpenAI-compatible endpoint — same reuse of runOpenAI as OpenRouter
 * above. See https://ai.google.dev/gemini-api/docs/openai for the compatibility layer
 * and https://ai.google.dev/gemini-api/docs/models for model names (`GEMINI_MODEL`).
 */
export function runGemini(fleet: Fleet, specs: readonly ToolSpec[], system: string, task: string, opts: LoopOptions): Promise<string> {
  return runOpenAI(fleet, specs, system, task, { ...opts, model: config.geminiModel, baseUrl: config.geminiBaseUrl, apiKey: apiKeyFor("gemini") });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function pickProvider(explicit?: Provider, env: NodeJS.ProcessEnv = process.env): Provider {
  if (explicit) return explicit;
  if (env.ANTHROPIC_API_KEY) return "claude";
  if (env.OPENAI_API_KEY) return "openai";
  if (env.OPENROUTER_API_KEY) return "openrouter";
  if (env.GEMINI_API_KEY) return "gemini";
  return "claude";
}

export interface Args {
  task: string;
  provider?: Provider;
  mode: Mode;
  routing: Routing;
  compareRouting: boolean;
  toolSearch: boolean;
  mcpUrl?: string[];
  maxTurns: number;
  verbose: boolean;
}

/**
 * Route to the one provider loop that matches `provider`.
 *
 * The single place that decides which runner a request reaches — shared by the normal
 * single-strategy run and by runCompare below, so there is exactly one dispatch chain
 * to keep in sync when a provider is added.
 */
export function dispatch(provider: Provider, fleet: Fleet, system: string, task: string, usage: Usage, args: Args): Promise<string> {
  const loop = { usage, maxTurns: args.maxTurns, verbose: args.verbose };
  switch (provider) {
    case "claude":
      return runClaude(fleet, fleet.specs, system, task, { ...loop, toolSearch: args.toolSearch });
    case "openrouter":
      return runOpenRouter(fleet, fleet.specs, system, task, loop);
    case "gemini":
      return runGemini(fleet, fleet.specs, system, task, loop);
    case "openai":
      return runOpenAI(fleet, fleet.specs, system, task, loop);
  }
}

/**
 * Run the same task under all three routing strategies and total each one.
 *
 * Three real LLM calls, not one — `--compare-routing` costs 3x a normal run.  That is
 * the deliberate trade for a same-run, same-fleet, same-task comparison: the numbers
 * line up because nothing else about the request changed between rows.
 */
export async function runCompare(provider: Provider, fleet: Fleet, args: Args): Promise<number> {
  const rows: [Routing, Usage][] = [];
  for (const routing of ROUTING_STRATEGIES) {
    const [system, preloaded] = await buildSystemPrompt(fleet, args.task, routing);
    const usage = new Usage();
    const answer = await dispatch(provider, fleet, system, args.task, usage, args);
    rows.push([routing, usage]);
    console.log(`=== routing=${routing}${preloaded ? ` skill=${preloaded}` : ""} ===`);
    console.log(answer);
    console.log();
  }

  const pad = (v: string | number, w: number, left = false) => (left ? String(v).padEnd(w) : String(v).padStart(w));
  const header = `${pad("routing", 10, true)} ${pad("in", 7)} ${pad("out", 7)} ${pad("total", 7)} ${pad("turns", 6)}`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const [routing, u] of rows) {
    console.log(`${pad(routing, 10, true)} ${pad(u.input, 7)} ${pad(u.output, 7)} ${pad(u.input + u.output, 7)} ${pad(u.turns, 6)}`);
  }
  return 0;
}

/** `open` is a seam for tests; it is the real connection everywhere else. */
export async function run(args: Args, open: (urls: string[]) => Promise<Connection> = connect): Promise<number> {
  const provider = pickProvider(args.provider);
  const urls = args.mcpUrl?.length ? args.mcpUrl : config.defaultMcpUrls;
  const usage = new Usage();
  const loop = { usage, maxTurns: args.maxTurns, verbose: args.verbose, toolSearch: args.toolSearch };

  if (provider === "claude" && args.mode === "connector") {
    // Nothing local to drive: the API is the MCP client. We still need the skill
    // catalog for the system prompt, so open short sessions just for that.
    const conn = await open(urls);
    let system: string;
    try {
      [system] = await buildSystemPrompt(conn.fleet, args.task, args.routing);
    } finally {
      await conn.close();
    }
    const answer = await runClaudeConnector(urls, system, args.task, loop);
    if (args.verbose) console.error(usage.report(args.routing));
    console.log(answer);
    return 0;
  }

  const conn = await open(urls);
  let answer: string;
  try {
    const { fleet } = conn;
    if (args.verbose) {
      for (const sess of fleet.sessions) {
        const info = sess.getServerVersion?.();
        if (info) console.error(`connected ${info.name} v${info.version}`);
      }
    }
    for (const name of fleet.collisions) {
      console.error(`warning: tool '${name}' served by more than one server — the first one listed wins`);
    }

    if (args.compareRouting) {
      if (args.verbose) console.error(`provider=${provider} tools=${fleet.specs.length} routing=compare`);
      return await runCompare(provider, fleet, args);
    }

    const [system, preloaded] = await buildSystemPrompt(fleet, args.task, args.routing);
    if (args.verbose) {
      console.error(`provider=${provider} tools=${fleet.specs.length} routing=${args.routing}` + (preloaded ? ` skill=${preloaded}` : ""));
    }
    answer = await dispatch(provider, fleet, system, args.task, usage, args);
  } finally {
    await conn.close();
  }
  if (args.verbose) console.error(usage.report(args.routing));
  console.log(answer);
  return 0;
}

const oneOf = <T extends string>(choices: readonly T[], value: string | undefined): value is T => value !== undefined && (choices as readonly string[]).includes(value);

export async function main(argv: string[], open?: (urls: string[]) => Promise<Connection>): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        provider: { type: "string" },
        mode: { type: "string", default: "local" },
        routing: { type: "string", default: "model" },
        "compare-routing": { type: "boolean", default: false },
        "tool-search": { type: "boolean", default: false },
        "mcp-url": { type: "string", multiple: true },
        "max-turns": { type: "string", default: "12" },
        verbose: { type: "boolean", default: false },
      },
    });
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
  const { values, positionals } = parsed;

  const bad = (flag: string, choices: readonly string[], got: string) => {
    console.error(`error: argument ${flag}: invalid choice: ${JSON.stringify(got)} (choose from ${choices.join(", ")})`);
    return 2;
  };
  if (values.provider !== undefined && !oneOf(PROVIDERS, values.provider)) return bad("--provider", PROVIDERS, values.provider);
  if (!oneOf(["local", "connector"] as const, values.mode)) return bad("--mode", ["local", "connector"], values.mode!);
  if (!oneOf(ROUTING_STRATEGIES, values.routing)) return bad("--routing", ROUTING_STRATEGIES, values.routing!);
  const maxTurns = Number.parseInt(values["max-turns"]!, 10);
  if (Number.isNaN(maxTurns)) {
    console.error(`error: argument --max-turns: invalid int value: ${JSON.stringify(values["max-turns"])}`);
    return 2;
  }
  if (positionals.length !== 1) {
    console.error('error: expected exactly one task argument, e.g. "a coin just alerted at 6.2 — real or noise?"');
    return 2;
  }

  const args: Args = {
    task: positionals[0]!,
    provider: values.provider as Provider | undefined,
    mode: values.mode as Mode,
    routing: values.routing as Routing,
    compareRouting: values["compare-routing"]!,
    toolSearch: values["tool-search"]!,
    mcpUrl: values["mcp-url"],
    maxTurns,
    verbose: values.verbose!,
  };

  if (!aiEnabled()) {
    console.error("USE_AI is not true — refusing to call an LLM.  Set USE_AI=true to opt in (this is the only script here that spends money).");
    return 2;
  }
  const provider = pickProvider(args.provider);
  if (args.mode === "connector" && provider !== "claude") {
    console.error("--mode connector is Claude-only; OpenAI needs --mode local.");
    return 2;
  }
  if (args.toolSearch && provider !== "claude") {
    console.error("--tool-search is Claude-only (server-side tool search).");
    return 2;
  }
  if (args.compareRouting && args.mode === "connector") {
    // run()'s connector branch returns before ever looking at compareRouting — reject
    // here rather than silently running one strategy and calling it done.
    console.error("--compare-routing needs --mode local; the connector path has no per-strategy system prompt to compare.");
    return 2;
  }
  // Before connecting, not after: a key missing at the far end of run() costs an MCP
  // session and, under --routing prefilter, the routing calls it already spent.
  const keyName = PROVIDER_KEYS[provider];
  if (keyName && !apiKeyFor(provider)) {
    console.error(`--provider ${provider} needs ${keyName} set`);
    return 2;
  }

  try {
    return await run(args, open);
  } catch (e) {
    if (e instanceof ConnectError) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? (e.stack ?? e.message) : e);
      process.exit(1);
    },
  );
}
