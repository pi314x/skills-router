/**
 * Offline tests for llmRouter.ts's provider wiring — Claude, OpenAI, OpenRouter, Gemini.
 *
 * No network and no real API keys: both vendor SDKs are replaced with fakes that just
 * record what they were asked to send. The point is to prove the *wiring* is right —
 * which base URL, API key and model string reaches the client — since that is the only
 * thing that can silently break when a new provider is bolted on. Actual prompt and
 * response quality is out of scope here; USE_AI gates that behind real money.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as lr from "../src/llmRouter.js";

const h = vi.hoisted(() => ({
  openaiInit: [] as Record<string, unknown>[],
  openaiCreate: vi.fn(),
  anthropicInits: { n: 0 },
  anthropicCreate: vi.fn(),
  anthropicBetaCreate: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: h.openaiCreate } };
    constructor(opts: Record<string, unknown>) {
      h.openaiInit.push(opts);
    }
  },
}));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: h.anthropicCreate };
    beta = { messages: { create: h.anthropicBetaCreate } };
    constructor() {
      h.anthropicInits.n++;
    }
  },
}));

const PROVIDER_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY"];
const clearProviderEnv = () => PROVIDER_ENV.forEach((v) => vi.stubEnv(v, ""));

const savedConfig = { ...lr.config };
beforeEach(() => {
  h.openaiInit.length = 0;
  h.anthropicInits.n = 0;
  h.openaiCreate.mockReset();
  h.anthropicCreate.mockReset();
  h.anthropicBetaCreate.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  Object.assign(lr.config, savedConfig);
});

const loop = () => ({ usage: new lr.Usage(), maxTurns: 1, verbose: false });
const noFleet = null as unknown as lr.Fleet;
const reply = (content: string) => ({ choices: [{ message: { content, tool_calls: null } }] });

function captureOutput() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  return { out, err };
}

describe("aiEnabled", () => {
  it.each([
    ["true", true],
    ["True", true],
    ["1", true],
    ["yes", true],
    ["on", true],
    ["false", false],
    ["0", false],
    ["", false],
  ])("reads USE_AI=%j as %s", (value, expected) => {
    expect(lr.aiEnabled({ USE_AI: value })).toBe(expected);
  });

  it("defaults off", () => {
    expect(lr.aiEnabled({})).toBe(false);
  });
});

describe("pickProvider", () => {
  it("lets an explicit choice win", () => {
    expect(lr.pickProvider("claude", { OPENROUTER_API_KEY: "k" })).toBe("claude");
  });

  it("prefers Anthropic, then OpenAI, OpenRouter, Gemini", () => {
    const all = { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", OPENROUTER_API_KEY: "c", GEMINI_API_KEY: "d" };
    expect(lr.pickProvider(undefined, all)).toBe("claude");
    expect(lr.pickProvider(undefined, { ...all, ANTHROPIC_API_KEY: "" })).toBe("openai");
    expect(lr.pickProvider(undefined, { OPENROUTER_API_KEY: "c", GEMINI_API_KEY: "d" })).toBe("openrouter");
    expect(lr.pickProvider(undefined, { GEMINI_API_KEY: "d" })).toBe("gemini");
  });

  it("defaults to claude with no keys", () => {
    expect(lr.pickProvider(undefined, {})).toBe("claude");
  });
});

describe("tool translation", () => {
  const schema = { type: "object", properties: {} };

  it("builds the OpenAI function shape", () => {
    expect(lr.toOpenAITools([new lr.ToolSpec("get_skill", "load a skill", schema)])).toEqual([
      { type: "function", function: { name: "get_skill", description: "load a skill", parameters: schema } },
    ]);
  });

  it("builds the Anthropic shape", () => {
    const tools = lr.toAnthropicTools([new lr.ToolSpec("get_skill", "load a skill", schema)]);
    expect(tools).toEqual([{ name: "get_skill", description: "load a skill", input_schema: schema }]);
    expect(tools[0]).not.toHaveProperty("defer_loading");
  });

  it("defers data tools but never the meta tools", () => {
    const tools = lr.toAnthropicTools([new lr.ToolSpec("list_skills", "", {}), new lr.ToolSpec("some_data_tool", "", {})], true);
    const byName = Object.fromEntries(tools.map((t) => [t.name as string, t]));
    expect(byName.list_skills).not.toHaveProperty("defer_loading");
    expect(byName.some_data_tool!.defer_loading).toBe(true);
  });

  it("defaults an empty ToolSpec", () => {
    const spec = new lr.ToolSpec("x", "", null);
    expect(spec.description).toBe("");
    expect(spec.schema).toEqual({ type: "object", properties: {} });
    expect(new lr.ToolSpec("x", undefined, {}).schema).toEqual({ type: "object", properties: {} });
  });
});

describe("token accounting", () => {
  it("reads the OpenAI shape", () => {
    expect(lr.tokenCounts({ prompt_tokens: 1204, completion_tokens: 88, total_tokens: 1292 })).toEqual([1204, 88]);
  });

  it("reads the Anthropic shape", () => {
    expect(lr.tokenCounts({ input_tokens: 900, output_tokens: 88, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })).toEqual([900, 88]);
  });

  it("adds Anthropic cache tokens to the input", () => {
    // Anthropic reports cache hits outside input_tokens.  Left out, a cached run looks
    // far cheaper than the prompt it actually sent — which would invert the very
    // comparison this counter exists to make.
    expect(lr.tokenCounts({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 4000, cache_creation_input_tokens: 50 })).toEqual([4150, 20]);
  });

  it("survives a provider that reports nothing", () => {
    // Some gateways omit usage entirely — that is not a reason to fail a good run.
    expect(lr.tokenCounts(undefined)).toEqual([0, 0]);
    expect(lr.tokenCounts(null)).toEqual([0, 0]);
    expect(lr.tokenCounts({})).toEqual([0, 0]);
    expect(lr.tokenCounts({ prompt_tokens: 12, completion_tokens: null })).toEqual([12, 0]);
  });

  it("accumulates and reports", () => {
    const usage = new lr.Usage();
    usage.record({ usage: { prompt_tokens: 100, completion_tokens: 10 } }, 0, false);
    usage.record({ usage: { prompt_tokens: 250, completion_tokens: 30 } }, 1, false);
    expect([usage.input, usage.output, usage.turns]).toEqual([350, 40, 2]);
    expect(usage.report("prefilter")).toBe("tokens: in=350 out=40 total=390 turns=2 routing=prefilter");
  });

  it("logs each turn only when verbose", () => {
    const { err } = captureOutput();
    const usage = new lr.Usage();
    const resp = { usage: { prompt_tokens: 7, completion_tokens: 3 } };
    usage.record(resp, 0, false);
    expect(err).toEqual([]);
    usage.record(resp, 1, true);
    expect(err.join("\n")).toContain("[1] tokens in=7 out=3");
  });
});

describe("OpenAI-compatible loop", () => {
  it("uses the default model and no explicit base URL", async () => {
    h.openaiCreate.mockResolvedValue(reply("ok"));
    expect(await lr.runOpenAI(noFleet, [], "sys", "task", loop())).toBe("ok");
    expect(h.openaiInit).toEqual([{ baseURL: undefined, apiKey: undefined }]);
    expect(h.openaiCreate.mock.calls[0]![0].model).toBe(lr.config.openaiModel);
  });

  it("points OpenRouter at its base URL, key and model", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    h.openaiCreate.mockResolvedValue(reply("ok"));
    expect(await lr.runOpenRouter(noFleet, [], "sys", "task", loop())).toBe("ok");
    expect(h.openaiInit).toEqual([{ baseURL: lr.config.openrouterBaseUrl, apiKey: "sk-or-test" }]);
    expect(h.openaiCreate.mock.calls[0]![0].model).toBe(lr.config.openrouterModel);
  });

  it("honours an OpenRouter model override", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    lr.config.openrouterModel = "anthropic/claude-opus-5";
    h.openaiCreate.mockResolvedValue(reply("ok"));
    await lr.runOpenRouter(noFleet, [], "sys", "task", loop());
    expect(h.openaiCreate.mock.calls[0]![0].model).toBe("anthropic/claude-opus-5");
  });

  it("points Gemini at its base URL, key and model", async () => {
    vi.stubEnv("GEMINI_API_KEY", "gem-test");
    h.openaiCreate.mockResolvedValue(reply("ok"));
    expect(await lr.runGemini(noFleet, [], "sys", "task", loop())).toBe("ok");
    expect(h.openaiInit).toEqual([{ baseURL: lr.config.geminiBaseUrl, apiKey: "gem-test" }]);
    expect(h.openaiCreate.mock.calls[0]![0].model).toBe(lr.config.geminiModel);
  });

  it("honours a Gemini model override", async () => {
    vi.stubEnv("GEMINI_API_KEY", "gem-test");
    lr.config.geminiModel = "gemini-2.5-pro";
    h.openaiCreate.mockResolvedValue(reply("ok"));
    await lr.runGemini(noFleet, [], "sys", "task", loop());
    expect(h.openaiCreate.mock.calls[0]![0].model).toBe("gemini-2.5-pro");
  });

  it("forwards tool calls to the fleet and counts every turn", async () => {
    // A tool_calls turn must reach fleet.call before the loop returns — this is the
    // one piece of behaviour OpenRouter and Gemini reuse unmodified from the OpenAI path.
    const calls: [string, unknown][] = [];
    const fleet = {
      call: async (name: string, args: unknown) => {
        calls.push([name, args]);
        return '{"ok": true}';
      },
    } as unknown as lr.Fleet;

    let n = 0;
    h.openaiCreate.mockImplementation(async () => {
      n++;
      const message =
        n === 1
          ? {
              role: "assistant",
              content: null,
              refusal: null,
              tool_calls: [{ id: "call_1", type: "function", function: { name: "get_skill", arguments: '{"name": "triage-alert"}' } }],
            }
          : { content: "done", tool_calls: null };
      return { choices: [{ message }], usage: { prompt_tokens: 100 * n, completion_tokens: 10 } };
    });

    const usage = new lr.Usage();
    expect(await lr.runOpenAI(fleet, [], "sys", "task", { usage, maxTurns: 3, verbose: false })).toBe("done");
    expect(calls).toEqual([["get_skill", { name: "triage-alert" }]]);
    // Every turn counts, the tool-calling one included — not just the turn that answered.
    expect([usage.input, usage.output, usage.turns]).toEqual([300, 20, 2]);

    // The replayed assistant turn drops null fields (gateways reject `refusal: null`),
    // and the tool result follows it.  `messages` is the same array each turn, so it
    // holds the whole conversation by now.
    const sent = h.openaiCreate.mock.calls[1]![0].messages as Record<string, unknown>[];
    expect(sent[2]).toEqual({
      role: "assistant",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "get_skill", arguments: '{"name": "triage-alert"}' } }],
    });
    expect(sent[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: '{"ok": true}' });
  });

  it("treats unparseable tool arguments as empty rather than failing the run", async () => {
    const call = vi.fn(async () => "{}");
    let n = 0;
    h.openaiCreate.mockImplementation(async () => {
      n++;
      return {
        choices: [
          {
            message:
              n === 1
                ? { content: null, tool_calls: [{ id: "c", function: { name: "list_skills", arguments: "{not json" } }] }
                : { content: "done", tool_calls: null },
          },
        ],
      };
    });
    await lr.runOpenAI({ call } as unknown as lr.Fleet, [], "s", "t", { usage: new lr.Usage(), maxTurns: 3, verbose: false });
    expect(call).toHaveBeenCalledWith("list_skills", {});
  });

  it("gives up after maxTurns", async () => {
    h.openaiCreate.mockResolvedValue({ choices: [{ message: { content: null, tool_calls: [{ id: "c", function: { name: "x", arguments: "{}" } }] } }] });
    const fleet = { call: async () => "{}" } as unknown as lr.Fleet;
    expect(await lr.runOpenAI(fleet, [], "s", "t", { usage: new lr.Usage(), maxTurns: 2, verbose: false })).toBe("(stopped after 2 turns without a final answer)");
    expect(h.openaiCreate).toHaveBeenCalledTimes(2);
  });
});

describe("Claude loop", () => {
  const anthropicUsage = (i: number, o: number) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });

  it("counts a paused turn", async () => {
    // A pause_turn response was generated and billed before we resend.  Counting it
    // only after the pause check would undercount exactly the runs that lean on
    // server-side tools — the ones most likely to pause.
    h.anthropicCreate
      .mockResolvedValueOnce({ stop_reason: "pause_turn", content: [], usage: anthropicUsage(500, 40) })
      .mockResolvedValueOnce({ stop_reason: "end_turn", content: [{ type: "text", text: "the answer" }], usage: anthropicUsage(600, 60) });
    const usage = new lr.Usage();
    const result = await lr.runClaude(noFleet, [], "sys", "task", { usage, maxTurns: 3, toolSearch: false, verbose: false });
    expect(result).toBe("the answer");
    expect([usage.input, usage.output, usage.turns]).toEqual([1100, 100, 2]);
  });

  it("returns all tool results in one user message", async () => {
    const fleet = { call: async (name: string) => `result-of-${name}` } as unknown as lr.Fleet;
    h.anthropicCreate
      .mockResolvedValueOnce({
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "t1", name: "list_skills", input: {} },
          { type: "tool_use", id: "t2", name: "get_radar", input: { symbol: "BTS" } },
        ],
      })
      .mockResolvedValueOnce({ stop_reason: "end_turn", content: [{ type: "text", text: "done" }] });
    const result = await lr.runClaude(fleet, [], "sys", "task", { usage: new lr.Usage(), maxTurns: 3, toolSearch: false, verbose: false });
    expect(result).toBe("done");
    const messages = h.anthropicCreate.mock.calls[1]![0].messages as { role: string; content: unknown }[];
    expect(messages.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "result-of-list_skills" },
        { type: "tool_result", tool_use_id: "t2", content: "result-of-get_radar" },
      ],
    });
  });

  it("adds the tool-search tool and defers data tools only when asked", async () => {
    h.anthropicCreate.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] });
    const specs = [new lr.ToolSpec("get_skill", "", {}), new lr.ToolSpec("get_radar", "", {})];
    await lr.runClaude(noFleet, specs, "sys", "task", { usage: new lr.Usage(), maxTurns: 1, toolSearch: true, verbose: false });
    const tools = h.anthropicCreate.mock.calls[0]![0].tools as Record<string, unknown>[];
    expect(tools.find((t) => t.name === "get_radar")!.defer_loading).toBe(true);
    expect(tools.find((t) => t.name === "get_skill")).not.toHaveProperty("defer_loading");
    expect(tools.at(-1)).toEqual({ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" });
  });

  it("sends one mcp_toolset per server in connector mode", async () => {
    h.anthropicBetaCreate.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] });
    await lr.runClaudeConnector(["https://a.example/mcp", "https://b.example/mcp"], "sys", "task", { usage: new lr.Usage(), maxTurns: 1, toolSearch: false, verbose: false });
    const req = h.anthropicBetaCreate.mock.calls[0]![0];
    expect(req.mcp_servers.map((s: { name: string }) => s.name)).toEqual(["mcp-0", "mcp-1"]);
    expect(req.tools).toEqual([
      { type: "mcp_toolset", mcp_server_name: "mcp-0" },
      { type: "mcp_toolset", mcp_server_name: "mcp-1" },
    ]);
  });
});

// ---------------------------------------------------------------------------

describe("MCP side", () => {
  const session = (impl: (p: { name: string; arguments?: Record<string, unknown> }) => unknown, tools: string[] = []): lr.McpSession => ({
    listTools: async () => ({ tools: tools.map((name) => ({ name })) }),
    callTool: async (p) => impl(p),
  });

  it("prefers structured content, then text blocks", async () => {
    expect(JSON.parse(await lr.callTool(session(() => ({ structuredContent: { a: 1 }, content: [{ type: "text", text: "ignored" }] })), "t"))).toEqual({ a: 1 });
    expect(await lr.callTool(session(() => ({ content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] })), "t")).toBe("one\ntwo");
  });

  it("returns errors as text rather than throwing", async () => {
    const thrown = JSON.parse(await lr.callTool(session(() => Promise.reject(new TypeError("boom"))), "t"));
    expect(thrown).toEqual({ error: "TypeError: boom", tool: "t" });
    const flagged = JSON.parse(await lr.callTool(session(() => ({ isError: true, content: [{ type: "text", text: "no such file" }] })), "t"));
    expect(flagged).toMatchObject({ error: "tool reported failure", tool: "t", detail: "no such file" });
  });

  it("lets the first server win a tool-name collision and reports the loser", async () => {
    const first = session(() => ({ content: [{ type: "text", text: "first" }] }), ["search"]);
    const second = session(() => ({ content: [{ type: "text", text: "second" }] }), ["search", "other"]);
    const fleet = new lr.Fleet();
    await fleet.add(first);
    await fleet.add(second);
    expect(fleet.collisions).toEqual(["search"]);
    expect(fleet.specs.map((s) => s.name)).toEqual(["search", "other"]);
    expect(await fleet.call("search", {})).toBe("first");
  });

  it("tells the model when no connected server serves a tool", async () => {
    const fleet = new lr.Fleet();
    await fleet.add(session(() => ({}), ["a"]));
    expect(JSON.parse(await fleet.call("missing", {}))).toEqual({ error: "no connected server serves tool 'missing'", available: ["a"] });
  });

  const skillServer = (matches: { name: string }[]) =>
    session(
      ({ name }) =>
        name === "list_skills"
          ? { structuredContent: { skills: [{ name: "triage-alert", description: "decide if it is real" }] } }
          : name === "route_skill"
            ? { structuredContent: { matches } }
            : { content: [{ type: "text", text: "# Skill: triage-alert\nthe body" }] },
      ["list_skills", "route_skill", "get_skill"],
    );

  async function fleetWith(s: lr.McpSession): Promise<lr.Fleet> {
    const fleet = new lr.Fleet();
    await fleet.add(s);
    return fleet;
  }

  it("builds a different system prompt per routing strategy", async () => {
    const fleet = await fleetWith(skillServer([{ name: "triage-alert" }]));

    expect(await lr.buildSystemPrompt(fleet, "t", "none")).toEqual([lr.SYSTEM_BASE, undefined]);

    const [model, modelSkill] = await lr.buildSystemPrompt(fleet, "t", "model");
    expect(model).toContain("- triage-alert: decide if it is real");
    expect(model).not.toContain("the body");
    expect(modelSkill).toBeUndefined();

    const [pre, preSkill] = await lr.buildSystemPrompt(fleet, "t", "prefilter");
    expect(pre).toContain("Follow this procedure");
    expect(pre).toContain("the body");
    expect(preSkill).toBe("triage-alert");
  });

  it("falls through to raw tools on a prefilter miss, and when no skill server is connected", async () => {
    const miss = await lr.buildSystemPrompt(await fleetWith(skillServer([])), "t", "prefilter");
    expect(miss[0]).toContain("No skill matches this task");
    expect(miss[1]).toBeUndefined();

    const none = await lr.buildSystemPrompt(new lr.Fleet(), "t", "model");
    expect(none[0]).toContain("No skill server is connected");
  });
});

// ---------------------------------------------------------------------------

describe("CLI plumbing", () => {
  // Trip-wire for the USE_AI=true tests below.  They exercise guards that are supposed
  // to reject *before* main() reaches run().  Should a guard ever regress, main() would
  // connect to the default MCP URLs and — with a key in the environment — bill a real
  // call.  Failing the test is the correct outcome there, not dialing out.
  const boom = async (): Promise<lr.Connection> => {
    throw new Error("main() proceeded past its guards into run()");
  };

  it.each(["openrouter", "gemini"])("accepts --provider %s", async (provider) => {
    vi.stubEnv("USE_AI", "");
    const { err } = captureOutput();
    // USE_AI is unset, so main() must reject *after* successfully parsing --provider —
    // an invalid choice would exit 2 earlier with a different message.
    expect(await lr.main(["--provider", provider, "some task"], boom)).toBe(2);
    expect(err.join("\n")).toContain("USE_AI");
  });

  it("rejects an unknown provider, mode or routing before anything else", async () => {
    const { err } = captureOutput();
    expect(await lr.main(["--provider", "bard", "t"], boom)).toBe(2);
    expect(await lr.main(["--mode", "remote", "t"], boom)).toBe(2);
    expect(await lr.main(["--routing", "magic", "t"], boom)).toBe(2);
    expect(err.join("\n")).toContain("invalid choice");
  });

  it("requires exactly one task", async () => {
    captureOutput();
    expect(await lr.main([], boom)).toBe(2);
    expect(await lr.main(["a", "b"], boom)).toBe(2);
  });

  it.each(["openrouter", "gemini"])("rejects --tool-search for %s", async (provider) => {
    vi.stubEnv("USE_AI", "true");
    clearProviderEnv();
    const { err } = captureOutput();
    expect(await lr.main(["--provider", provider, "--tool-search", "some task"], boom)).toBe(2);
    expect(err.join("\n")).toContain("tool-search");
  });

  it.each(["openrouter", "gemini"])("rejects --mode connector for %s", async (provider) => {
    vi.stubEnv("USE_AI", "true");
    clearProviderEnv();
    const { err } = captureOutput();
    expect(await lr.main(["--provider", provider, "--mode", "connector", "some task"], boom)).toBe(2);
    expect(err.join("\n")).toContain("connector");
  });

  it.each([
    ["openrouter", "OPENROUTER_API_KEY"],
    ["gemini", "GEMINI_API_KEY"],
  ])("rejects a missing %s key before connecting", async (provider, envVar) => {
    // The check must fire in main(), not deep inside run(): at the far end it costs an
    // MCP session first, and under --routing prefilter the routing calls that session
    // already spent.
    vi.stubEnv("USE_AI", "true");
    clearProviderEnv();
    const { err } = captureOutput();
    expect(await lr.main(["--provider", provider, "some task"], boom)).toBe(2);
    expect(err.join("\n")).toContain(envVar);
  });

  it("counts a blank gateway key as missing", async () => {
    // A commented-out .env line left as `OPENROUTER_API_KEY=` is not a key.
    vi.stubEnv("USE_AI", "true");
    clearProviderEnv();
    vi.stubEnv("OPENROUTER_API_KEY", "   ");
    const { err } = captureOutput();
    expect(await lr.main(["--provider", "openrouter", "some task"], boom)).toBe(2);
    expect(err.join("\n")).toContain("OPENROUTER_API_KEY");
  });

  it("rejects --compare-routing with connector mode", async () => {
    // run()'s connector branch returns before ever consulting compareRouting — silently
    // running one strategy would be worse than refusing, since the output looks like a
    // comparison but isn't one.
    vi.stubEnv("USE_AI", "true");
    clearProviderEnv();
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    const { err } = captureOutput();
    expect(await lr.main(["--compare-routing", "--mode", "connector", "some task"], boom)).toBe(2);
    expect(err.join("\n")).toContain("--compare-routing");
  });

  it("reports an unreachable server with exit 1", async () => {
    vi.stubEnv("USE_AI", "true");
    clearProviderEnv();
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const { err } = captureOutput();
    const unreachable = async (): Promise<lr.Connection> => {
      throw new lr.ConnectError("cannot reach MCP server http://x/mcp: boom");
    };
    expect(await lr.main(["some task"], unreachable)).toBe(1);
    expect(err.join("\n")).toContain("cannot reach MCP server");
  });
});

describe("run()", () => {
  const args = (over: Partial<lr.Args> = {}): lr.Args => ({
    task: "some task",
    mode: "local",
    routing: "none",
    compareRouting: false,
    toolSearch: false,
    maxTurns: 1,
    verbose: false,
    ...over,
  });
  const open = (fleet: lr.Fleet = new lr.Fleet()) => async (): Promise<lr.Connection> => ({ fleet, close: async () => undefined });

  it.each([
    ["claude", () => expect(h.anthropicInits.n).toBe(1)],
    ["openai", () => expect(h.openaiInit).toEqual([{ baseURL: undefined, apiKey: undefined }])],
    ["openrouter", () => expect(h.openaiInit[0]!.baseURL).toBe(lr.config.openrouterBaseUrl)],
    ["gemini", () => expect(h.openaiInit[0]!.baseURL).toBe(lr.config.geminiBaseUrl)],
  ] as [lr.Provider, () => void][])("sends %s to its own runner", async (provider, assertReached) => {
    // Without this, dropping a branch from the dispatch chain sends the request to the
    // OpenAI arm — its endpoint, model and key — with every other test still green and
    // only the bill to show for it.
    vi.stubEnv("OPENROUTER_API_KEY", "k");
    vi.stubEnv("GEMINI_API_KEY", "k");
    h.openaiCreate.mockResolvedValue(reply("answer"));
    h.anthropicCreate.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: "answer" }] });
    const { out } = captureOutput();
    expect(await lr.run(args({ provider }), open())).toBe(0);
    assertReached();
    expect(out.join("\n").trim()).toBe("answer");
  });

  it("closes the connection even when the provider throws", async () => {
    h.openaiCreate.mockRejectedValue(new Error("rate limited"));
    const close = vi.fn(async () => undefined);
    await expect(lr.run(args({ provider: "openai" }), async () => ({ fleet: new lr.Fleet(), close }))).rejects.toThrow("rate limited");
    expect(close).toHaveBeenCalledOnce();
  });

  it("reports the token total on --verbose only, and keeps stdout to the answer", async () => {
    h.openaiCreate.mockResolvedValue({ ...reply("answer"), usage: { prompt_tokens: 1204, completion_tokens: 88 } });

    const quiet = captureOutput();
    expect(await lr.run(args({ provider: "openai", routing: "prefilter" }), open())).toBe(0);
    expect(quiet.err.join("\n")).not.toContain("tokens:");
    expect(quiet.out.join("\n").trim()).toBe("answer");

    vi.restoreAllMocks(); // drops the console spies — and the fake SDK's canned reply with them
    h.openaiCreate.mockResolvedValue({ ...reply("answer"), usage: { prompt_tokens: 1204, completion_tokens: 88 } });
    const loud = captureOutput();
    expect(await lr.run(args({ provider: "openai", routing: "prefilter", verbose: true }), open())).toBe(0);
    expect(loud.err.join("\n")).toContain("tokens: in=1204 out=88 total=1292 turns=1 routing=prefilter");
    // The answer still goes to stdout alone, so `... > answer.txt` stays clean.
    expect(loud.out.join("\n").trim()).toBe("answer");
  });

  it("--compare-routing runs all three strategies and tables each one's cost", async () => {
    // A fresh prompt per strategy (so each gets its own routing decision, not the same
    // one three times), and every strategy's cost reported — not just the last.
    const fleet = new lr.Fleet();
    await fleet.add({
      listTools: async () => ({ tools: [{ name: "list_skills" }, { name: "route_skill" }, { name: "get_skill" }] }),
      callTool: async ({ name }) =>
        name === "list_skills"
          ? { structuredContent: { skills: [{ name: "triage-alert", description: "d" }] } }
          : name === "route_skill"
            ? { structuredContent: { matches: [{ name: "triage-alert" }] } }
            : { content: [{ type: "text", text: "BODY" }] },
    });

    const costs: Record<string, [number, number]> = { model: [1000, 100], prefilter: [400, 50], none: [2000, 200] };
    h.openaiCreate.mockImplementation(async ({ messages }: { messages: { content: string }[] }) => {
      const system = messages[0]!.content;
      const routing = system.includes("Follow this procedure") ? "prefilter" : system.includes("Available skills") ? "model" : "none";
      const [i, o] = costs[routing]!;
      return { ...reply(`answer-for-${routing}`), usage: { prompt_tokens: i, completion_tokens: o } };
    });

    const { out } = captureOutput();
    expect(await lr.run(args({ provider: "openai", routing: "model", compareRouting: true }), open(fleet))).toBe(0);

    const text = out.join("\n");
    for (const routing of ["model", "prefilter", "none"]) expect(text).toContain(`answer-for-${routing}`);
    expect(text).toContain("=== routing=prefilter skill=triage-alert ===");
    expect(text).not.toContain("=== routing=model skill=");

    const rows = Object.fromEntries(
      text
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .filter(([first]) => first !== undefined && first in costs)
        .filter((cols) => cols.length === 5)
        .map(([first, ...rest]) => [first, rest]),
    );
    expect(rows.model).toEqual(["1000", "100", "1100", "1"]);
    expect(rows.prefilter).toEqual(["400", "50", "450", "1"]);
    expect(rows.none).toEqual(["2000", "200", "2200", "1"]);
    // Row order is the strategy order, with the header above it.
    expect(text.indexOf("model   ")).toBeLessThan(text.indexOf("prefilter  "));
  });
});
