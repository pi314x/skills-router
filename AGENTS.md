# AGENTS.md

Guidance for agents (and humans) working in this repo.

## What this is

An MCP server that serves *procedures* (skills, as Markdown files under the shared
`skills/`) rather than tools, implemented three times:

- `python-mcp-server/` — the reference implementation. `skill_server.py` is the MCP
  server; `skills.py` is the stdlib-only loader, validator and lexical router — no
  network, no MCP, no LLM provider; `llm_router.py` is the reference client that
  drives the catalog from Claude, OpenAI, OpenRouter, or Gemini and is the only file
  here that spends money (gated behind `USE_AI=true`).
- `ts-mcp-server/` — the TypeScript port (server, router, CLI, LLM client).
- `java-mcp-server/` — the Spring Boot port.

All three read the same `skills/*.md` and must route the same tasks identically, so a
change to routing behavior belongs in all three.

Opt-in token accounting (`CTX_LEDGER_FILE`, format in the ctx-ledger repo's `SPEC.md`) is in
Python (`ledger.py`, `ledger_tokens.py`) and TypeScript (`src/ledger.ts`, `src/ledger-tokens.ts`),
not yet in Java. The TypeScript files are **byte-identical copies** of `ctx-ledger/canonical/`:
never edit them here, change the canonical file and copy it out. ctx-ledger's tests fail if they
drift, and they run the Python writer and counter against the real validator and the TypeScript
counter. `list_skills` records the all-inline baseline; `route_skill` and `get_skill` record `0`. The Python and TypeScript commands
below run from their own directory, not the repo root.

## Setup

```bash
cd python-mcp-server
pip install -r requirements-server.txt   # server + llm_router.py deps
pip install pytest
```

## Tests

```bash
cd python-mcp-server && python3 -m pytest tests/ -q
cd ts-mcp-server && npm test
```

`examples/skills/` is a second catalog with its own routing tests
(`tests/test_examples.py`, `test/examples.test.ts`). Keep it separate from `skills/`:
never add a README or other non-skill `*.md` inside either directory, because the loader
parses every `*.md` there and raises on one without frontmatter.

On Windows, set `PYTHONUTF8=1` for the Python suite: `tests/test_skills.py` reads
`skill_server.py` with the default encoding, which is cp1252 there.

All tests are offline — no network, no real API keys, no LLM calls. Tests for
`llm_router.py`'s provider wiring (`tests/test_llm_router.py`) fake the
`openai.AsyncOpenAI` client to check what would have been sent (base URL, API
key, model), not to actually call a model. Keep new provider/transport tests
offline the same way: never let a test spend money or require network access.

`tests/test_skills.py` treats the six routing test cases as acceptance criteria
for the lexical router — a new skill that steals one of those matches is a real
regression, not a flaky test.

## Adding an LLM provider to llm_router.py

- If the provider speaks the OpenAI Chat Completions API (OpenRouter, Gemini via
  its OpenAI-compat endpoint, most gateways do), reuse `run_openai` with a
  different `base_url`/`api_key`/`model` rather than writing a new
  request/response translation — see `run_openrouter`/`run_gemini` for the
  pattern.
- Only add real translation code (like `to_anthropic_tools`/`to_openai_tools`)
  for a genuinely different wire shape.
- Wire the provider into `pick_provider` (env-var auto-detection) and the
  `--provider` argparse choices, and check whether Claude-only flags
  (`--mode connector`, `--tool-search`) should reject it.
- A provider needing its own API key belongs in `PROVIDER_KEYS`, so `main()`
  rejects a missing one before anything connects rather than after an MCP
  session (and, under `--routing prefilter`, its routing calls) is spent.
- Every loop must `usage.record(resp, turn, verbose)` on each response, including
  ones it is about to discard or resend — they were billed. `token_counts`
  handles both usage shapes; extend it there, not in the loop.
- A provider reachable from `dispatch()` is automatically covered by
  `--compare-routing` (`run_compare`) too — don't special-case it there.

## Conventions

- No comments explaining *what* code does — only *why*, for non-obvious
  constraints or workarounds.
- Don't add abstractions, config flags, or error handling for cases that can't
  happen; keep changes minimal and scoped to the task.
- Never commit secrets — `.env` is gitignored; only `.env.example` (with blank
  values) is tracked.
