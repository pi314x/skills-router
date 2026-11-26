/**
 * skills.ts — the skill registry + lexical router.
 *
 * A **tool** is one capability with a JSON schema (`get_radar`, `create_ticket`), served
 * by whichever MCP server owns that domain.  A **skill** is a *procedure*: which of
 * those tools to call, in what order, and how to read the result without fooling
 * yourself.  Skills live in `skills/*.md` as plain Markdown with a small frontmatter
 * block — data, not code, so adding one never touches TypeScript.
 *
 * Why a registry at all?  Because "let the LLM pick" only scales while every option fits
 * in the prompt.  A dozen tools fit; a dozen tools x a dozen procedures, each a page of
 * instructions, do not.  So the registry does **progressive disclosure**:
 *
 *     1. always in context:  the INDEX — one line per skill (name + description)
 *     2. loaded on demand:   the BODY — the full procedure, fetched by name
 *
 * `route()` adds an optional pre-filter in front of that: a BM25-ish lexical score over
 * the catalog that shortlists the top-k skills for a task string.  It is deliberately
 * dependency-free and deterministic — no embeddings, no model call, no network — so it
 * is cheap enough to run on every request and testable offline.  Use it to shrink the
 * index, or to skip a model round trip entirely on an obvious match; the model still
 * makes the final call.
 *
 * Nothing here knows about MCP, OpenAI or Anthropic — `server.ts` serves it over MCP,
 * `llmRouter.ts` drives it from either provider, and `cli.ts` inspects it offline.
 * This is the same registry as `skills.py` and the Java build, and scores identically.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** `ts-mcp-server/src` and `ts-mcp-server/dist` both sit two levels under the repo root. */
export const SKILLS_DIR = join(import.meta.dirname, "..", "..", "skills");

// Frontmatter keys that are comma-separated lists rather than scalars.
const LIST_KEYS = ["keywords", "tools"] as const;

/**
 * Field weights for the lexical router.  The body is deliberately absent: it is prose
 * written for the model to *follow*, not to be matched against, and scoring it makes
 * every skill a weak match for everything (the body of check-tradeability contains the
 * word "explain", so "explain the python garbage collector" used to match it).  Routing
 * happens on the metadata alone, which is why the description is the field worth
 * spending time on — it is the entire routing surface.
 */
export const FIELD_WEIGHTS = { name: 4.0, keywords: 3.0, description: 2.0 } as const;

type RoutedField = keyof typeof FIELD_WEIGHTS;

// Words that appear in nearly every task string here and so separate nothing.
const STOPWORDS: ReadonlySet<string> = new Set(
  `a an the and or of to in on for with at by is are was were be been it its this that
   i we you my our me please can could should would do does did how what why when which`
    .split(/\s+/)
    .filter(Boolean),
);

/** Lowercase word tokens, stopworded, crudely singularized (flags→flag). */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (let w of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
    if (STOPWORDS.has(w) || w.length < 2) continue;
    if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
    out.push(w);
  }
  return out;
}

export interface IndexEntry {
  name: string;
  description: string;
  tools: string[];
}

/** One procedure: frontmatter metadata + the Markdown body the model reads. */
export class Skill {
  constructor(
    readonly name: string,
    readonly description: string,
    readonly keywords: string[] = [],
    readonly tools: string[] = [],
    readonly body = "",
    readonly path?: string,
  ) {}

  /** The cheap half — always in context.  No body: that is the whole point. */
  indexEntry(): IndexEntry {
    return { name: this.name, description: this.description, tools: this.tools };
  }

  /** The expensive half — fetched by name once the model has chosen. */
  render(): string {
    let head = `# Skill: ${this.name}\n\n${this.description}\n`;
    if (this.tools.length) head += `\nTools this skill uses: ${this.tools.join(", ")}\n`;
    return `${head}\n${this.body.trim()}\n`;
  }

  field(which: RoutedField): string {
    switch (which) {
      case "name":
        return this.name.replaceAll("-", " ");
      case "keywords":
        return this.keywords.join(" ");
      case "description":
        return this.description;
    }
  }
}

export type Catalog = Map<string, Skill>;

// ---------------------------------------------------------------------------
// Loading — frontmatter is parsed by hand so the toolkit gains no YAML dependency
// ---------------------------------------------------------------------------

const stripQuotes = (v: string): string => v.replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "");

/**
 * Parse one `---` frontmatter block + Markdown body into a Skill.
 *
 * Throws on a missing block or a missing name/description — a skill the router cannot
 * describe is worse than no skill, because it still costs a line of context on every
 * single request.
 */
export function parseSkill(text: string, path?: string): Skill {
  const where = path ?? "<string>";
  const stripped = text.trimStart();
  if (!stripped.startsWith("---")) throw new Error(`${where}: missing '---' frontmatter block`);
  const rest = stripped.slice(3).replace(/^[\r\n]+/, "");
  const end = rest.indexOf("\n---");
  if (end < 0) throw new Error(`${where}: unterminated frontmatter block`);
  const metaSrc = rest.slice(0, end);
  const body = rest.slice(end + 4).replace(/^[\r\n]+/, "");

  const meta: Record<string, string> = {};
  for (const raw of metaSrc.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) throw new Error(`${where}: bad frontmatter line ${JSON.stringify(line)}`);
    meta[line.slice(0, colon).trim().toLowerCase()] = stripQuotes(line.slice(colon + 1).trim());
  }

  for (const required of ["name", "description"]) {
    if (!meta[required]) throw new Error(`${where}: frontmatter needs a ${required}`);
  }

  const lists = Object.fromEntries(
    LIST_KEYS.map((k) => [
      k,
      (meta[k] ?? "")
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean),
    ]),
  ) as Record<(typeof LIST_KEYS)[number], string[]>;

  return new Skill(meta.name!, meta.description!, lists.keywords, lists.tools, body, path);
}

/**
 * Load every `*.md` in `root` into {name: Skill}, sorted by file name.
 *
 * A malformed file throws rather than being skipped silently: a skill that fails to
 * load is a routing hole, and a hole you cannot see is the expensive kind.
 */
export function loadSkills(root: string = SKILLS_DIR): Catalog {
  const skills: Catalog = new Map();
  const files = readdirSync(root).filter((f) => f.endsWith(".md")).sort();
  for (const f of files) {
    const p = join(root, f);
    const s = parseSkill(readFileSync(p, "utf-8"), p);
    const prior = skills.get(s.name);
    if (prior) throw new Error(`${p}: duplicate skill name '${s.name}' (also ${prior.path})`);
    skills.set(s.name, s);
  }
  return skills;
}

/**
 * Human-readable problems — unknown tool references, empty bodies.
 *
 * Called by the MCP server's `--check` so a typo'd tool name in a skill shows up in the
 * log rather than as a model hallucinating a tool that isn't there.
 */
export function validate(skills: Catalog, knownTools?: Iterable<string>): string[] {
  const problems: string[] = [];
  const known = knownTools ? new Set(knownTools) : undefined;
  for (const s of skills.values()) {
    if (!s.body.trim()) problems.push(`${s.name}: empty body`);
    if (known) {
      for (const t of s.tools) {
        if (!known.has(t)) problems.push(`${s.name}: references unknown tool '${t}'`);
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// The index — the only skill content that lives in context unconditionally
// ---------------------------------------------------------------------------

export function index(skills: Catalog): IndexEntry[] {
  return [...skills.values()].map((s) => s.indexEntry());
}

/** The index as a compact block for a system prompt (~1 line per skill). */
export function indexText(skills: Catalog): string {
  return [...skills.values()].map((s) => `- ${s.name}: ${s.description}`).join("\n");
}

// ---------------------------------------------------------------------------
// The lexical router — an optional pre-filter, not a decision-maker
// ---------------------------------------------------------------------------

/**
 * Inverse document frequency over the catalog.
 *
 * With six skills this mostly does one job: kill the words every skill shares
 * ('pump', 'radar', 'coin') so they stop dominating every score.
 */
function idf(skills: readonly Skill[]): Map<string, number> {
  const n = skills.length;
  const df = new Map<string, number>();
  for (const s of skills) {
    const seen = new Set<string>();
    for (const which of Object.keys(FIELD_WEIGHTS) as RoutedField[]) {
      for (const t of tokenize(s.field(which))) seen.add(t);
    }
    for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1);
  }
  return new Map([...df].map(([t, c]) => [t, Math.log(1.0 + (n - c + 0.5) / (c + 0.5))]));
}

/**
 * BM25-ish score of one skill's metadata against a task string.
 *
 * Term frequency is saturated (tf/(tf+1)) so padding a keyword list with the same
 * word nine times cannot outrank a skill actually *named* after it.
 */
export function score(query: string, skill: Skill, idfs: ReadonlyMap<string, number>): number {
  const q = tokenize(query);
  if (!q.length) return 0;
  const uniqueQuery = new Set(q);
  let total = 0;
  for (const [which, weight] of Object.entries(FIELD_WEIGHTS) as [RoutedField, number][]) {
    const toks = tokenize(skill.field(which));
    if (!toks.length) continue;
    const counts = new Map<string, number>();
    for (const t of toks) counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const t of uniqueQuery) {
      const tf = counts.get(t) ?? 0;
      if (tf) total += weight * (idfs.get(t) ?? 1.0) * (tf / (tf + 1.0));
    }
  }
  return total;
}

export type Hit = [skill: Skill, score: number];

/**
 * Shortlist the skills worth showing the model for this task, best first.
 *
 * Returns [] when nothing clears `minScore` — an honest "no skill fits", which the
 * caller should treat as "hand the model the raw tools", never as "use the least-bad
 * skill".  Forcing a procedure onto a task it wasn't written for is how routers
 * produce confident nonsense.
 */
export function route(query: string, skills: Catalog, topK = 3, minScore = 0.5): Hit[] {
  const ranked = [...skills.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const idfs = idf(ranked);
  return ranked
    .map((s): Hit => [s, score(query, s, idfs)])
    .filter(([, v]) => v >= minScore)
    .sort(([a, av], [b, bv]) => bv - av || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, Math.max(1, topK));
}
