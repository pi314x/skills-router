# skill-router — TypeScript build

The same server as the Python one in the repo root, on Node 20+ and the official
[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk). It reads
the same `../skills/*.md`, serves the same three tools, and its router is a port of
`skills.py` that scores identically — the six routing cases and the README's near-tie
numbers (`hunt-targets` 1.733 vs `triage-alert` 1.723) are pinned in `test/skills.test.ts`.

```bash
cd ts-mcp-server
npm install
npm run check                # validate the catalog, no listener — CI-safe
npm run serve                # http://127.0.0.1:8001/mcp
npm run skills -- --list     # the index a model would see (offline, free)
npm run skills -- --route "a coin alerted at 6.2 — real or noise?"
npm test                     # offline: no network, no API keys, no LLM calls

claude mcp add --transport http skills http://localhost:8001/mcp
```

`npm run build` compiles to `dist/`; run it with `node dist/server.js`.

## What is in here

| Path | Role |
|---|---|
| `src/skills.ts` | Loader, validator, index, lexical router. No MCP, no provider, no network |
| `src/server.ts` | The MCP server: 3 tools, `skill://` resources, a `use_skill` prompt, `/health` and `/info` |
| `src/cli.ts` | `--list` / `--route` / `--show` — inspect what the model would be handed |
| `src/llmRouter.ts` | Reference client — Claude, OpenAI, OpenRouter or Gemini, three routing strategies, many servers. The only file that spends money (`USE_AI=true`) |
| `test/` | Router acceptance cases, MCP surface, HTTP guards, provider wiring |

## Configuration

Same environment variables as the Python server: `SKILLS_DIR`, `MCP_HOST`, `MCP_PORT`
(or `PORT`), `MCP_PATH`, `MCP_TOKEN`, `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`,
`MCP_TRANSPORT`. For `llmRouter.ts`: `USE_AI`, `MCP_URLS`, `CLAUDE_MODEL`, `OPENAI_MODEL`,
`OPENROUTER_MODEL`, `GEMINI_MODEL` and the provider keys. A `.env` in this directory is
loaded by `llmRouter.ts`.

## Differences from the Python build

- **Stateless HTTP only.** Every tool is one request/response, so each POST gets a fresh
  server and transport; `GET /mcp` is 405. That is what `--stateless` does in the Python
  server, and here it is the only mode.
- **No legacy SSE transport.** Streamable HTTP and stdio only (`--transport sse` is rejected).
- **No `python-mcp-server/bench/token_report.py` port.** It measures the *catalog*, not the server, so the
  Python script's numbers are the same for this build.
- Host/Origin allow-lists and the bearer-token check are implemented in `server.ts` itself
  rather than by the SDK, with the same defaults and the same `/health` exemption.
- `--mode connector` and `--compare-routing` behave as in Python, but verbose output omits
  the MCP protocol version, which the TS client does not expose.
- With stdio, catalog-load errors go to **stderr**. (The Python server prints them to
  stdout, which corrupts the stream under `--transport stdio`.)

## Docker

The image needs the repo's `skills/`, so build from the repo root:

```bash
docker build -f ts-mcp-server/Dockerfile -t skill-router-ts .
docker run --rm -p 8001:8001 -e MCP_ALLOWED_HOSTS=localhost:8001,localhost skill-router-ts
```
