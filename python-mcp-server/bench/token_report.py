#!/usr/bin/env python3
"""How many tokens does skill-router keep out of a model's context?

Builds, from the real catalog and the real routing code, what a model would be sent in each setup
and counts it:

  all inline        every skill's full procedure pasted into the prompt (the baseline)
  index flow        the server's three tool definitions + the `list_skills` result; then one `get_skill` body
  pre-filter flow   the `route_skill` and `get_skill` definitions + the `route_skill` result; then one body

A saving only counts if the right skill is reachable, so every task names the skill it needs and the report
says how often `route_skill` returned it.

    pip install tiktoken                       # once; not part of requirements-server.txt
    cd python-mcp-server
    python bench/token_report.py               # print the tables
    python bench/token_report.py --write       # also refresh the block between the markers in the root README.md

Counting: OpenAI rows are exact for the o200k_base encoding (GPT-4o, GPT-4.1, GPT-5 families). Whether the
GPT-6 family uses it is not confirmed, so those rows say "assumed". Claude rows are an ESTIMATE: an OpenAI
tokenizer undercounts Claude tokens (Anthropic's own guidance: roughly 15-20% on typical text, more on code),
so the o200k_base count is multiplied by CLAUDE_FACTOR and labelled as an estimate. Exact Claude counts need
Anthropic's count_tokens endpoint and an API key; this script calls no network service. The percentage saved
does not depend on the factor, because it cancels.

The server module cannot be imported without the MCP SDK 2.x, so the three tool definitions are read from the
source of skill_server.py (name, docstring, signature) and shaped like the Python SDK's schemas. The two fixed
hint strings in the results are read from the same source.
"""
from __future__ import annotations

import argparse
import ast
import json
import re
import statistics
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO = ROOT.parent                       # the README with the token-report markers lives here
sys.path.insert(0, str(ROOT))

import skills as sk  # noqa: E402  (needs ROOT on the path)

CLAUDE_FACTOR = 1.2

# Lineup as listed by third-party model/pricing pages on 2026-11-24 (OpenAI's own page was not consulted);
# suffixes such as 6.1 or 6.2 differ between those pages, so the family name is used.
ROWS = [
    ("claude", "Claude Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5", f"estimate: o200k_base x {CLAUDE_FACTOR}"),
    ("openai", "GPT-6 Astra, Sol, Terra, Luna", "o200k_base (assumed for GPT-6)"),
    ("openai", "GPT-5.5", "o200k_base"),
]

_TYPES = {"str": "string", "int": "integer", "float": "number", "bool": "boolean"}


def tool_definitions(source: Path) -> dict[str, dict]:
    """The @mcp.tool functions of skill_server.py as a model is shown them: name, description, input schema."""
    out: dict[str, dict] = {}
    for node in ast.parse(source.read_text(encoding="utf-8")).body:
        if not isinstance(node, ast.FunctionDef):
            continue
        if not any(isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr == "tool"
                   for d in node.decorator_list):
            continue
        args = node.args.args
        defaults = [None] * (len(args) - len(node.args.defaults)) + list(node.args.defaults)
        props: dict[str, dict] = {}
        required: list[str] = []
        for arg, default in zip(args, defaults):
            kind = _TYPES.get(ast.unparse(arg.annotation) if arg.annotation else "str", "string")
            prop: dict = {"title": arg.arg.replace("_", " ").title(), "type": kind}
            if default is None:
                required.append(arg.arg)
            else:
                prop = {"default": ast.literal_eval(default), **prop}
            props[arg.arg] = prop
        schema: dict = {"properties": props, "title": f"{node.name}Arguments", "type": "object"}
        if required:
            schema["required"] = required
        out[node.name] = {"name": node.name, "description": ast.get_docstring(node) or "", "inputSchema": schema}
    return out


def constant_fields(source: Path, func: str, keys: tuple[str, ...]) -> dict[str, str]:
    """String constants under `keys` in the dict literals a function returns (the fixed hints)."""
    found: dict[str, str] = {}
    for node in ast.walk(ast.parse(source.read_text(encoding="utf-8"))):
        if isinstance(node, ast.FunctionDef) and node.name == func:
            for sub in ast.walk(node):
                if isinstance(sub, ast.Dict):
                    for k, v in zip(sub.keys, sub.values):
                        if isinstance(k, ast.Constant) and k.value in keys \
                                and isinstance(v, ast.Constant) and isinstance(v.value, str):
                            found[k.value] = v.value
    return found


def as_text(result: object) -> str:
    return json.dumps(result, indent=2, ensure_ascii=False)


def make_counter(family: str, encode):
    def count(defs: list[dict], texts: list[str]) -> int:
        if family == "claude":
            shaped = [{"name": d["name"], "description": d["description"], "input_schema": d["inputSchema"]} for d in defs]
        else:
            shaped = [{"type": "function", "function": {"name": d["name"], "description": d["description"],
                                                         "parameters": d["inputSchema"]}} for d in defs]
        raw = (len(encode(json.dumps(shaped, ensure_ascii=False))) if defs else 0) + sum(len(encode(t)) for t in texts)
        return round(raw * CLAUDE_FACTOR) if family == "claude" else raw
    return count


def n(value: float) -> str:
    return f"{round(value):,}"


def pct(saved: float, base: float) -> str:
    return f"{saved / base * 100:.1f}%"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--write", action="store_true", help="refresh the token-report block in README.md")
    args = ap.parse_args()

    try:
        import tiktoken
    except ImportError:
        print("tiktoken is not installed. Run: pip install tiktoken", file=sys.stderr)
        return 2
    encoding = tiktoken.get_encoding("o200k_base")
    encode = lambda text: encoding.encode(text, disallowed_special=())  # noqa: E731

    skills = sk.load_skills()
    server = ROOT / "skill_server.py"
    defs = tool_definitions(server)
    all_defs = [defs[name] for name in ("list_skills", "route_skill", "get_skill")]
    filter_defs = [defs["route_skill"], defs["get_skill"]]
    list_hints = constant_fields(server, "list_skills", ("next", "note"))
    route_hints = constant_fields(server, "route_skill", ("note",))

    listing = as_text({"count": len(skills), "skills": sk.index(skills), **list_hints})
    bodies = {name: s.render() for name, s in skills.items()}
    inline = "\n\n".join(bodies.values())
    tasks = json.loads((ROOT / "bench" / "tasks.json").read_text(encoding="utf-8"))["tasks"]

    # Route every task the way the server does, and note whether the needed skill came back.
    routed = []
    for t in tasks:
        hits = sk.route(t["task"], skills, top_k=3)
        result = {"task": t["task"],
                  "matches": [{"name": s.name, "score": round(v, 3), "description": s.description, "tools": s.tools}
                              for s, v in hits],
                  **route_hints}
        names = [s.name for s, _ in hits]
        routed.append({"task": t["task"], "expect": t["expect"], "names": names, "text": as_text(result)})

    def served(r) -> bool:
        return not r["names"] if r["expect"] is None else r["expect"] in r["names"]

    out: list[str] = []
    out.append(f"Measured on the shipped catalog: **{len(skills)} skills** ({n(len(inline))} characters of procedures). "
               "Tokens a model is sent for skills, per request.")
    out.append("")
    out.append("| Model | Counted as | All skills inline | Index flow, nothing picked yet | "
               "Index flow, after one skill (mean) | Saved | Saved % |")
    out.append("|---|---|---:|---:|---:|---:|---:|")
    for family, label, basis in ROWS:
        count = make_counter(family, encode)
        base = count([], [inline])
        idle = count(all_defs, [listing])
        after = statistics.mean(count(all_defs, [listing, body]) for body in bodies.values())
        out.append(f"| {label} | {basis} | {n(base)} | {n(idle)} | {n(after)} | {n(base - after)} | {pct(base - after, base)} |")

    out.append("")
    out.append("**Pre-filter flow** (`route_skill` shortlists, then one `get_skill`; median over the tasks it served):")
    out.append("")
    out.append("| Model | Counted as | All skills inline | Pre-filter flow, after one skill (median) | Saved | Saved % |")
    out.append("|---|---|---:|---:|---:|---:|")
    for family, label, basis in ROWS:
        count = make_counter(family, encode)
        base = count([], [inline])
        costs = [count(filter_defs, [r["text"], bodies[r["expect"]]]) for r in routed if r["expect"] and served(r)]
        med = statistics.median(costs)
        out.append(f"| {label} | {basis} | {n(base)} | {n(med)} | {n(base - med)} | {pct(base - med, base)} |")

    positives = [r for r in routed if r["expect"]]
    negatives = [r for r in routed if r["expect"] is None]
    top1 = sum(1 for r in positives if r["names"][:1] == [r["expect"]])
    top3 = sum(1 for r in positives if served(r))
    out.append("")
    out.append(f"`route_skill` returned the needed skill first for **{top1} of {len(positives)}** tasks and within its top 3 "
               f"for **{top3} of {len(positives)}**; for the {len(negatives)} tasks no skill fits it returned nothing for "
               f"**{sum(1 for r in negatives if served(r))} of {len(negatives)}**.")
    missed = [r for r in routed if not served(r)]
    if missed:
        out.append("")
        out.append("Not served:")
        out.append("")
        for r in missed:
            want = "nothing" if r["expect"] is None else r["expect"]
            got = ", ".join(r["names"]) if r["names"] else "nothing"
            out.append(f'- "{r["task"]}": needed {want}; returned {got}')

    exact = make_counter("openai", encode)
    avg_body = statistics.mean(exact([], [b]) for b in bodies.values())
    avg_entry = statistics.mean(exact([], [as_text(e)]) for e in sk.index(skills))
    out.append("")
    out.append(f"**Each skill added to the catalog** adds about {n(avg_body)} tokens to the all-inline prompt and about "
               f"{n(avg_entry)} to the index (means over these skills, o200k_base), so the saving grows with the catalog.")
    out.append("")
    out.append(f"Claude rows use a factor of {CLAUDE_FACTOR} on the o200k_base count; see `bench/token_report.py`.")

    block = "\n".join(out)
    print(block)

    if args.write:
        readme = REPO / "README.md"
        text = readme.read_text(encoding="utf-8")
        pattern = re.compile(r"(<!-- token-report:start -->).*?(<!-- token-report:end -->)", re.S)
        if not pattern.search(text):
            print("README.md has no <!-- token-report:start --> / <!-- token-report:end --> markers.", file=sys.stderr)
            return 1
        readme.write_text(pattern.sub(lambda m: f"{m.group(1)}\n{block}\n{m.group(2)}", text), encoding="utf-8")
        print("README.md updated.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
