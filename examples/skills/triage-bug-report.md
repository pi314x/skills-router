---
name: triage-bug-report
description: A user filed an issue as a bug — decide whether it is reproducible, a duplicate, missing information, or not a bug, and say what is needed next.
keywords: bug, issue, bug report, triage, reproduce, reproduction, repro, duplicate, steps to reproduce, stack trace, label, needs info, filed
tools: issue_read, search_issues, search_code
---

The cheapest wrong answers are closing a real bug as a duplicate and asking a reporter
for information they already gave. Read everything before you decide.

1. **Read the issue and every comment.** `issue_read` with `method: get`, then
   `method: get_comments`. The repro, a workaround, or a maintainer's answer is often
   in the comments, not the first post.
2. **Reduce the report to three facts:** what they did, what they expected, what
   happened. If one is missing the issue needs information — skip to step 5 and ask for
   exactly that fact, nothing more.
3. **Search for duplicates.** `search_issues` with two or three queries: the error
   message verbatim, the component name, the symptom in plain words. Include closed
   issues. A duplicate must share the *cause*, not just the symptom — "it crashes"
   matches half the tracker. Link another issue only if it has the same error or the
   same trigger.
4. **Find the code path.** `search_code` for a distinctive string from the error or
   stack trace. If you can see how that path would fail with the reporter's input, say
   so — it is a hypothesis, not a reproduction.
5. **Classify, and name the evidence for the class you pick:**
   - *reproducible* — exact steps and a code path that is consistent with them
   - *needs info* — the one missing fact, asked as a question
   - *duplicate* — the link and the shared cause
   - *not a bug* — the documentation or code that says this is intended
   - *can't tell* — what you checked and what is still unknown
6. **Draft the reply; do not post it.**

You cannot run the code, so "reproducible" means the steps and code path agree, not
that you watched it fail — say that in the reply. Check the version in the report
against the latest release before calling something a live bug: it may already be fixed.
