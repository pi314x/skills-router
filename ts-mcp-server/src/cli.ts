/**
 * cli.ts — inspect exactly what the model would be handed, without spending a token.
 *
 *     npm run skills -- --list                       # the index the model sees
 *     npm run skills -- --route "a coin alerted at score 6.2"
 *     npm run skills -- --show triage-alert          # the full procedure
 */

import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { SKILLS_DIR, index, indexText, loadSkills, route, validate } from "./skills.js";

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

export function main(argv: string[]): number {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        dir: { type: "string", default: SKILLS_DIR },
        list: { type: "boolean", default: false },
        route: { type: "string" },
        show: { type: "string" },
        top: { type: "string", default: "3" },
        json: { type: "boolean", default: false },
      },
    }));
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
  const top = Number.parseInt(values.top!, 10);
  if (Number.isNaN(top)) {
    console.error(`error: --top expects an integer, got ${JSON.stringify(values.top)}`);
    return 2;
  }

  const skills = loadSkills(values.dir);
  for (const p of validate(skills)) console.log(`warning: ${p}`);

  if (values.show !== undefined) {
    const s = skills.get(values.show);
    if (!s) {
      console.log(`no such skill: ${values.show}  (have: ${[...skills.keys()].join(", ")})`);
      return 1;
    }
    console.log(s.render());
    return 0;
  }

  if (values.route !== undefined) {
    const hits = route(values.route, skills, top);
    if (values.json) {
      console.log(
        JSON.stringify(
          hits.map(([s, v]) => ({ name: s.name, score: round3(v), description: s.description })),
          null,
          2,
        ),
      );
    } else if (!hits.length) {
      console.log("no skill matched — hand the model the raw tools instead");
    } else {
      for (const [s, v] of hits) console.log(`${v.toFixed(2).padStart(6)}  ${s.name.padEnd(22)} ${s.description}`);
    }
    return 0;
  }

  console.log(values.json ? JSON.stringify(index(skills), null, 2) : indexText(skills));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
