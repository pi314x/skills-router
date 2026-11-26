# skill-router

**An MCP server that serves *skills* — procedures — rather than domain tools.**

Tool servers are everywhere. The procedure that says *how to use* those tools —
which to call, in what order, and how to read the result without fooling yourself —
usually lives in a prompt somebody pasted, or nowhere. This holds the procedures, and
routes a task to the right one.

```
┌──────────────┐   list/route/get_skill   ┌──────────────────┐
│              │ ───────────────────────► │  skill-router    │  procedures
│  MCP client  │                          └──────────────────┘
│  (the model) │   whatever the skill uses┌──────────────────┐
│              │ ───────────────────────► │  your domain     │  capabilities
└──────────────┘                          │  MCP server(s)   │
                                          └──────────────────┘
```

It **composes with** your existing MCP servers, it does not wrap them. Three tools:

| Tool | Returns | Cost |
|---|---|---|
| `list_skills()` | the index — name + one-line description | ~150 bytes per skill |
| `route_skill(task)` | a lexical shortlist for a task string | no model call, no network |
| `get_skill(name)` | the full procedure | ~2 KB, once, for the one chosen |

That split is the whole design — **progressive disclosure**. Only the index sits in
context; a body is fetched when it is wanted. Adding a skill costs a line, not a page.

## Token savings

Without a router, every skill's procedure would sit in the prompt all the time. With it, the model sees an index and fetches the one body it needs. The numbers below are measured, not derived from a formula: [`python-mcp-server/bench/token_report.py`](python-mcp-server/bench/token_report.py) builds what a model would be sent from the real catalog and the real routing code, and counts it.

<!-- token-report:start -->
Measured on the shipped catalog: **6 skills** (12,782 characters of procedures). Tokens a model is sent for skills, per request.

| Model | Counted as | All skills inline | Index flow, nothing picked yet | Index flow, after one skill (mean) | Saved | Saved % |
|---|---|---:|---:|---:|---:|---:|
| Claude Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 | estimate: o200k_base x 1.2 | 3,707 | 1,014 | 1,632 | 2,075 | 56.0% |
| GPT-6 Astra, Sol, Terra, Luna | o200k_base (assumed for GPT-6) | 3,089 | 870 | 1,385 | 1,704 | 55.2% |
| GPT-5.5 | o200k_base | 3,089 | 870 | 1,385 | 1,704 | 55.2% |

**Pre-filter flow** (`route_skill` shortlists, then one `get_skill`; median over the tasks it served):

| Model | Counted as | All skills inline | Pre-filter flow, after one skill (median) | Saved | Saved % |
|---|---|---:|---:|---:|---:|
| Claude Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 | estimate: o200k_base x 1.2 | 3,707 | 1,244 | 2,462 | 66.4% |
| GPT-6 Astra, Sol, Terra, Luna | o200k_base (assumed for GPT-6) | 3,089 | 1,054 | 2,035 | 65.9% |
| GPT-5.5 | o200k_base | 3,089 | 1,054 | 2,035 | 65.9% |

`route_skill` returned the needed skill first for **12 of 12** tasks and within its top 3 for **12 of 12**; for the 2 tasks no skill fits it returned nothing for **0 of 2**.

Not served:

- "What is the weather in Paris tomorrow?": needed nothing; returned hunt-targets
- "Explain how the Python garbage collector works": needed nothing; returned hunt-targets

**Each skill added to the catalog** adds about 515 tokens to the all-inline prompt and about 79 to the index (means over these skills, o200k_base), so the saving grows with the catalog.

Claude rows use a factor of 1.2 on the o200k_base count; see `python-mcp-server/bench/token_report.py`.
<!-- token-report:end -->

How to read this:

- **A small catalog.** The six shipped skills are the example crypto detection toolkit. The saving is modest at six and grows with every skill added, because a skill adds its whole body to the all-inline prompt but only one line to the index (the per-skill figures above).
- **A saving only counts if the right skill is reachable.** Each of the [tasks](bench/tasks.json) names the skill it needs and is phrased in plain words, not copied from the descriptions. For a task no skill fits, `route_skill` should return nothing, and the "Not served" list shows where it did not. One word that appears in a single skill is enough to clear the floor: with a handful of skills, such a word scores high, so a stray "tomorrow" (in a keyword list) or "work" (in a description) matched `hunt-targets`. The phrasing the tests use ("Explain the python garbage collector") does return nothing.
- **Tokens, not dollars.** Cached prompt content is cheaper to resend, so with prompt caching the bill shrinks by less than the token count, while the context window still benefits. Hosts that already load skills on demand capture this saving themselves.
- **How the counts are made.** OpenAI counts use `o200k_base`, which is exact for that encoding; whether the GPT-6 family uses it is not confirmed, so those rows say "assumed". Claude counts are an **estimate** (`o200k_base` × 1.2, because OpenAI tokenizers undercount Claude by roughly 15–20%), since exact Claude counts need Anthropic's `count_tokens` endpoint and an API key; the percentage does not depend on the factor. OpenAI model names come from third-party listings checked on 2026-11-24 and may change. Tool results are counted as pretty-printed JSON. The server module needs the MCP SDK 2.x to import, so the three tool definitions are read from the source of `python-mcp-server/skill_server.py` and shaped like the Python SDK's schemas, which makes them close, not byte-exact.

Reproduce, or refresh the tables:

```bash
cd python-mcp-server
pip install tiktoken                    # once; not part of requirements-server.txt
python bench/token_report.py --write    # re-measure and rewrite the tables above
```

## Sharing the accounting (optional)

Set `CTX_LEDGER_FILE=<path>` and the Python and TypeScript servers append one line per tool call to a [ctx-ledger](https://github.com/pi314x/ctx-ledger) file, so the saving can be summed with that of [mcp-gate](https://github.com/pi314x/mcp-gate) and the others:

- `list_skills`: `sent` is the index; `baseline` is every procedure inline, the same baseline as the table above.
- `route_skill` and `get_skill`: the size of the answer, each with a baseline of `0`. The fetched body is already inside the all-inline baseline and the shortlist is extra work in the flow, so both lower the saving instead of vanishing from it. A flow of `list_skills` and `get_skill` therefore nets out to the index flow of the table above, and one that also calls `route_skill` additionally pays for the shortlist.

Lines hold counts and ids only (no task text, skill names or procedures), and a ledger that cannot be written never fails a call. Tokens use the same `heuristic-v1` estimate as lean-context; the Python and TypeScript counters are checked against each other by ctx-ledger's tests. It is off unless the file is set. The Java build does not write the ledger yet.

## Quick start

The server exists in three languages — [Python](python-mcp-server/), [TypeScript](ts-mcp-server/README.md)
and [Java](java-mcp-server/README.md) — all reading the shared `skills/` directory at the repo
root. Pick one; they serve the same three tools and route the same tasks identically.

**Python** (MCP SDK 2.x):

```bash
cd python-mcp-server
pip install -r requirements-server.txt
python skill_server.py --check          # validate the catalog, no listener — CI-safe
python skill_server.py                  # http://127.0.0.1:8001/mcp

python skills.py --list                 # the index a model would see (offline, free)
python skills.py --route "a coin alerted at 6.2 — real?"
python skills.py --show triage-alert
```

**TypeScript** (Node 20+):

```bash
cd ts-mcp-server
npm install
npm run check                           # validate the catalog, no listener — CI-safe
npm run serve                           # http://127.0.0.1:8001/mcp

npm run skills -- --list
npm run skills -- --route "a coin alerted at 6.2 — real?"
```

Connect it to Claude Code alongside whatever else you use:

```bash
claude mcp add --transport http skills http://localhost:8001/mcp
```

## Writing a skill

A skill is a Markdown file. Frontmatter, then the procedure:

```markdown
---
name: triage-alert
description: A coin is scoring high on the live radar right now — decide whether real
  accumulation is forming or it is a single-signal false alarm.
keywords: alert, flag, triage, false alarm, accumulation, orderbook, right now
tools: get_radar, get_pressure_flags, get_weights, get_regime, get_klines
---

Most flags are noise. The job is to reject fast and cheaply, not to find a reason to
believe. Work in this order and stop at the first step that rejects.

1. **Read the board, not the coin.** …
```

Data, not code — adding one touches no Python. `tools:` names what a **client** needs
from its *other* MCP servers; this server never calls them. `/info` reports the union
as `client_must_serve`, because a procedure step naming a tool nobody serves fails
**silently**: the model follows the instruction and invents the call.

**The `description` line is the entire routing surface.** It is worth more editing
time than the procedure is — see below.

## Two properties worth defending

**The router can return nothing.** `route_skill` returns `[]` when nothing clears the
score floor, and every caller treats that as *use the raw tools*. A router that always
returns its best guess will confidently apply a trading procedure to a question about
the weather, and a procedure reads like authority.

**Routing scores metadata only, never skill bodies.** A body is prose for the model to
follow; scoring it makes every skill a weak match for any word its instructions happen
to use — "explain the python garbage collector" once matched the skill whose procedure
says *"Explain why the size is small"*. Both properties are pinned by tests.

## The routing ladder

Four tiers, cheapest first. Move down only when the tier above stops working.

1. **Native tool calling.** Hand the model every tool and let it pick. Right up to
   ~15–20 tools, and it needs no router at all. What it does not solve is *procedure*.
2. **Index + fetch.** This project's default. Descriptions in the system prompt; the
   model calls `get_skill(name)` for the one it picks. The tier that scales.
3. **Pre-filter, then fetch.** `route_skill(task)` ranks before the model sees
   anything — BM25-ish, deterministic, ~0 ms. Swap in embeddings when the catalog
   reaches a few hundred and paraphrase starts to matter; the interface is unchanged.
   The catch is that it commits before the model has reasoned, and short tasks go
   near-tied: *"a coin alerted at 6.2 — real?"* scores `hunt-targets` 1.733 against
   `triage-alert` 1.723, because "coin" and "alert" pull different ways. Add the word
   "noise" and `triage-alert` wins 4.03 to 1.73. That is why tier 2 is the default —
   it shows the model the index and lets it choose.
4. **Server-side tool search.** On Claude, `defer_loading: true` plus
   `tool_search_tool_bm25_20251119`: schemas load on demand and are *appended*, so the
   prompt cache survives. `llm_router.py --tool-search`.

## Driving it from a model

`python-mcp-server/llm_router.py` is the reference client and the proof the design is
provider-neutral: MCP is the registry, and the only vendor-specific code is ~40 lines of
schema translation. It connects to several servers and merges their catalogs. The
TypeScript build has the same client as `ts-mcp-server/src/llmRouter.ts`
(`npm run ask -- "…"`, same flags).

```bash
cd python-mcp-server
export USE_AI=true ANTHROPIC_API_KEY=...
python llm_router.py "a coin just alerted at 6.2 — real or noise?"
python llm_router.py --mcp-url http://127.0.0.1:8001/mcp \
                     --mcp-url http://127.0.0.1:9000/mcp "..."     # + a domain server
python llm_router.py --provider openai --routing prefilter "..."
python llm_router.py --provider openrouter "..."          # OPENROUTER_API_KEY, any model OpenRouter serves
python llm_router.py --provider gemini "..."              # GEMINI_API_KEY, via Gemini's OpenAI-compat endpoint
```

| | Claude | OpenAI | OpenRouter | Gemini |
|---|---|---|---|---|
| Tool shape | `{name, description, input_schema}` | `{type:"function", function:{…, parameters}}` | same as OpenAI | same as OpenAI |
| Results | `tool_result` blocks, **all in one** user message | one `{role:"tool", tool_call_id}` message each | same as OpenAI | same as OpenAI |
| Talks to MCP directly | yes — `mcp_servers` + `mcp_toolset` (`--mode connector`) | no; you run the client | no; you run the client | no; you run the client |
| Server-side tool routing | yes — tool search + `defer_loading` | no; use tier 3 | no; use tier 3 | no; use tier 3 |
| Model | `CLAUDE_MODEL` | `OPENAI_MODEL` | `OPENROUTER_MODEL` — e.g. `anthropic/claude-opus-5`, `meta-llama/llama-3.1-70b-instruct` | `GEMINI_MODEL` — e.g. `gemini-flash-latest`, `gemini-2.5-pro` |

OpenRouter and Gemini both speak the same Chat Completions API as OpenAI (Gemini via
its own OpenAI-compatibility endpoint) — `run_openai` drives all three, each provider
just supplying its own base URL, API key and model string, so there is no
provider-specific request/response translation to write or test beyond that.

`--verbose` reports what the run actually cost, per turn and as a total, so the
tiers above can be compared rather than asserted:

```
  [0] tokens in=1204 out=88
  [1] tokens in=1613 out=142
tokens: in=2817 out=230 total=3047 turns=2 routing=prefilter
```

It goes to stderr — stdout still carries only the answer. Anthropic reports cache
hits outside `input_tokens`, so those are added back in: `in=` is the size of the
prompt that was actually sent, which is the number the tiers are arguing about.

`--compare-routing` runs all three tiers back to back — same fleet, same task,
same provider — and tables the totals instead of making you run it three times
and diff the output by eye:

```
=== routing=model skill=triage-alert ===
<answer>

=== routing=prefilter skill=triage-alert ===
<answer>

=== routing=none ===
<answer>

routing         in     out   total  turns
-----------------------------------------
model         2817     230    3047      2
prefilter     1904     180    2084      1
none          3502     310    3812      3
```

It costs 3 LLM calls, not 1 — that is the deliberate trade for numbers that are
actually comparable, since nothing else about the request changes between rows.
`--mode connector` has no per-strategy system prompt to compare against, so the
two flags are rejected together.

## Java build

[`java-mcp-server/`](java-mcp-server/README.md) is the same server on Spring Boot 4.1
+ Spring AI 2.0 — **File → Import → Maven → Existing Maven Projects**, then Run As.
It reads the same `skills/*.md`, and its `SkillRouter` is a port of `python-mcp-server/skills.py` pinned
to the same six acceptance cases: both implementations score an identical task
identically.

## TypeScript build

[`ts-mcp-server/`](ts-mcp-server/README.md) is the same server on Node 20+ and the official
MCP TypeScript SDK — the loader and router, the MCP server, the offline CLI, and the
`llm_router` client, all ported. It reads the same `skills/*.md` and scores the same
tasks identically (`cd ts-mcp-server && npm install && npm test`).

## What is in here

| Path | Role |
|---|---|
| `skills/*.md` | The catalog. Data, not code |
| `examples/skills/*.md` | Five domain-neutral example skills (GitHub, Postgres) — see [`examples/`](examples/README.md) |
| `python-mcp-server/skills.py` | Loader, validator, index, lexical router. **Stdlib only** — no MCP, no provider, no network |
| `python-mcp-server/skill_server.py` | The MCP server (Python SDK 2.x): 3 tools, `skill://` resources, a `use_skill` prompt |
| `python-mcp-server/llm_router.py` | Reference client — Claude, OpenAI, OpenRouter or Gemini, three routing strategies, many servers |
| `python-mcp-server/tests/` | Offline. The six routing cases in `test_skills.py` are acceptance criteria |
| `python-mcp-server/bench/` | Token-savings measurement behind the tables above |
| `python-mcp-server/{Dockerfile,deploy/}` | Image and hardened systemd unit for the Python server |
| `ts-mcp-server/` | The same server, CLI and LLM client in TypeScript |
| `java-mcp-server/` | The same server in Java/Spring Boot |
| `docker-compose.yml` | Runs the Python server (and the Java one under `--profile java`) |
| `docs/MCP_SERVER.md` | Transports, auth, TLS, Docker/systemd, per-client config |

The shipped catalog is six skills for a [crypto pump-and-dump detection
toolkit](https://github.com/pi314x/pump-and-dump-toolkit) — real ones, kept as worked
examples of what a good procedure looks like (each carries that project's own honest
caveats rather than laundering its tools into confident advice). Point `SKILLS_DIR` at
your own directory to serve a different catalog; nothing else changes.

**Want skills that are not about crypto?** [`examples/`](examples/README.md) has five
you can use directly or copy: `review-pull-request`, `triage-bug-report`,
`investigate-ci-failure`, `release-notes` and `diagnose-slow-query`. They expect the
official GitHub MCP server (and a read-only Postgres one for the last), and are served
with `SKILLS_DIR=examples/skills`. They live apart from `skills/` on purpose: the crypto
catalog's routing cases are acceptance tests, and a new skill in the same directory can
steal one.

## What this does not fix

- **Routing is not grounding.** Loading the right procedure does not stop a model
  inventing a value. That is what tool results and a "never invent" system prompt are
  for, and it still needs checking.
- **A skill is only as honest as its text.** A procedure written without the caveats
  will launder the same tools into confident advice.
- **Adding skills is not free.** Each costs an index line on every request and, more
  importantly, adds a way for the router to be wrong. Six well-separated skills beat
  twenty overlapping ones.

MIT licensed.
