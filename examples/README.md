# Example skills

Five skills you can use as-is, or copy as a starting point for your own. They are
domain-neutral — software engineering on GitHub, plus one for Postgres — unlike the six
crypto skills in [`../skills/`](../skills/), which are specific to one project.

| Skill | Use it when | Tools it expects the client to have |
|---|---|---|
| [`review-pull-request`](skills/review-pull-request.md) | reviewing an open PR for correctness and risk | `pull_request_read`, `search_code`, `get_file_contents` |
| [`triage-bug-report`](skills/triage-bug-report.md) | deciding whether a filed bug is real, a duplicate, or needs info | `issue_read`, `search_issues`, `search_code` |
| [`investigate-ci-failure`](skills/investigate-ci-failure.md) | a build is red and you need real regression vs flaky vs infrastructure | `pull_request_read`, `actions_list`, `get_job_logs` |
| [`release-notes`](skills/release-notes.md) | drafting notes from what was merged since the last release | `get_latest_release`, `list_tags`, `list_commits`, `list_pull_requests`, `pull_request_read` |
| [`diagnose-slow-query`](skills/diagnose-slow-query.md) | a Postgres query is slow and you want the cause before adding an index | `query` |

## Try them

Point any of the three servers at this directory instead of `../skills`:

```bash
# Python                                  # TypeScript
cd python-mcp-server                      cd ts-mcp-server
SKILLS_DIR=../examples/skills \           SKILLS_DIR=../examples/skills \
  python skill_server.py                    npm run serve

# Offline, no server: what the router would pick
cd ts-mcp-server
npm run skills -- --dir ../examples/skills --route "why is the build failing?"
```

Then connect the tool servers the skills name next to it — the skills call those, this
server never does:

- **GitHub** — the official [github-mcp-server](https://github.com/github/github-mcp-server).
  The skills use its current, method-based tools (`pull_request_read` with
  `method: get | get_files | get_diff | get_status`, `issue_read`, `actions_list`).
  Older forks and releases expose separate tools such as `get_pull_request_files`; if
  yours does, edit the `tools:` line and the method names in the procedure to match.
- **Postgres** — a server with a read-only `query` tool, such as the reference
  `@modelcontextprotocol/server-postgres`.

`python skill_server.py --check` (or `npm run check`) prints `client must serve:` — compare
that list with what your connected servers actually expose. A step that names a tool nobody
serves fails silently: the model follows the procedure and invents the call.

## What they have in common

These follow the same shape as the crypto skills, which is what makes them worth copying:

- They open with the **mistake to avoid** (rerunning until green, adding an index because a
  query is slow), not with a description of the task.
- Steps are **ordered**, and say what to do when a step rejects or comes up empty.
- Every one says what it **cannot know** — "reproducible" means the steps and code path
  agree, not that you watched it fail — so the tool output is not turned into certainty.
- They are **read-only** and say so. None posts a comment, merges, reruns or writes.
- The `description` carries the routing. Generic words in a name or description match
  unrelated tasks: this set was renamed from `write-release-notes` to `release-notes`
  because "write me a haiku" matched it.

`python-mcp-server/tests/test_examples.py` and `ts-mcp-server/test/examples.test.ts` pin
that all five load, route their own tasks, and decline unrelated ones.
