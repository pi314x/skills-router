---
name: release-notes
description: Draft release notes from the pull requests merged since the last release, grouped by what users will notice rather than by who changed what.
keywords: release notes, changelog, release, tag, merged, since last release, upgrade, breaking change
tools: get_latest_release, list_tags, list_commits, list_pull_requests, pull_request_read
---

Notes copied from commit messages read like a team diary. Write them for someone
deciding whether to upgrade.

1. **Find the boundary.** `get_latest_release`; if the repository only tags, use
   `list_tags`. The boundary is that release's date and commit. If neither exists, ask
   for the starting point — do not guess a range.
2. **Collect what shipped.** `list_pull_requests` with `state: closed`, newest first,
   keeping only pull requests **merged** after the boundary. Closed is not merged: a
   PR closed unmerged did not ship. Cross-check with `list_commits` on the default
   branch since the boundary to catch direct pushes.
3. **Read each pull request.** `pull_request_read` with `method: get`. The description
   says what changed for a user; titles are often written for reviewers. Note labels
   and any "breaking" marker.
4. **Group by user impact:** Breaking changes first — always, writing "None" if empty —
   then New, Fixed, Changed. Fold internal-only work (refactors, CI, tests, dependency
   bumps with no user effect) into one line, "Internal maintenance".
5. **Write each entry as one sentence in the user's terms,** with the PR number. For a
   breaking change add what the reader must do to upgrade.

The notes are only as complete as the descriptions: a PR can ship behaviour its
description never mentions. List any PR you could not classify instead of guessing. This
skill produces draft Markdown — it does not tag or publish a release.
