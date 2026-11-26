---
name: investigate-ci-failure
description: A CI run is red — decide whether the failure is a real regression in the change, a flaky test, or an infrastructure problem, from the failing job's own logs.
keywords: ci, build, failing, failed, red, pipeline, workflow, actions, flaky, test failure, logs, job, rerun, broken build, checks
tools: pull_request_read, actions_list, get_job_logs
---

Rerunning until it is green is how a real regression gets merged. Decide what failed
before you decide what to do about it.

1. **Find the failing run.** For a pull request, `pull_request_read` with
   `method: get_status` lists the checks. Otherwise `actions_list` with
   `method: list_workflow_runs`, filtered to the branch. Record the run id and *which
   jobs* failed — "CI failed" is not a finding.
2. **Find the failing step.** `actions_list` with `method: list_workflow_jobs` for that
   run. A failure in checkout, setup or dependency install happened before any of the
   change's code ran.
3. **Read only the failing log.** `get_job_logs` with the `run_id` and
   `failed_only: true`. Read from the **first** error, not the last line: the end of a
   log is usually the runner reporting that a step failed, and the cause is earlier.
   Quote that first error.
4. **Classify it:**
   - *Infrastructure* — network timeouts, rate limits, a full runner disk, "service
     unavailable", or failure in a setup step. Not caused by the change.
   - *Flaky* — the same test passes on other runs of the same commit or on the base
     branch, the failure is a timeout, ordering or port clash, and the test touches
     nothing the change did. This needs evidence: compare with another run
     (`list_workflow_runs` on the base branch). One lucky rerun is weak evidence.
   - *Real* — the failing test or compile error is in, or downstream of, the files the
     change touched, and the base branch is green.
5. **Answer in three parts:** the verdict, the quoted error, and the evidence for the
   class. If you cannot decide, say which run would settle it.

Logs are truncated and one error message can have several causes. Do not call a test
flaky because it looks flaky — only a contradicting run makes it flaky. Re-running a
workflow is a human decision; this skill does not do it.
