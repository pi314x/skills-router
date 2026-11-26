---
name: review-pull-request
description: Review an open pull request for correctness and risk — does the change do what it claims, and what could it break that the diff does not show.
keywords: review, pull request, pr, prs, diff, code review, approve, merge, changes requested, regression, risk, reviewer
tools: pull_request_read, search_code, get_file_contents
---

A clean-looking diff is not a correct one. The job is to find what the change can
break, not to confirm that it reads well. Skip style, naming and formatting unless they
hide a bug — a linter owns those.

1. **Read the claim before the code.** `pull_request_read` with `method: get` returns
   the title, description, base branch, size and draft state. Write the PR's claim as
   one sentence. If you cannot, that is a finding: it is probably two changes.
2. **Size the change.** `method: get_files` lists each file with additions and
   deletions. Note files the description never mentions, deleted tests, and lockfile or
   generated-file churn that can hide real edits. Past roughly 600 changed lines of
   hand-written code a full review does not fit in one pass: review the riskiest files
   and say which ones you left out.
3. **Read in risk order, not file order.** Auth and permissions, data migrations,
   anything that deletes or overwrites, error handling, concurrency — then the rest.
   `method: get_diff` returns the whole diff; for a big PR read single files at the head
   ref with `get_file_contents`.
4. **For each changed function, ask who else calls it.** `search_code` for the symbol.
   A changed signature, default or return shape with callers outside the diff is the
   most common way a green PR breaks the main branch.
5. **Would the new tests fail without the change?** A test added next to a fix that
   also passes on the old code proves nothing. Read what each new test asserts.
6. **Check CI.** `method: get_status` shows the checks. Red is not yours to explain
   away, and green only means what the tests cover.

Report a verdict — approve, request changes, or cannot assess — then findings by
severity, each with `file:line` and what breaks. Keep "I verified this" apart from "this
looks wrong but I could not confirm it".

You see the diff, not the running system. Name every file you did not read as
unreviewed rather than approving what you skimmed. This skill only reads: never post a
review or merge from it.
