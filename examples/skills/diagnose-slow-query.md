---
name: diagnose-slow-query
description: A Postgres query is slow — find out why from its query plan and table statistics, and propose a fix without running anything that changes data.
keywords: slow query, postgres, postgresql, sql, explain, explain analyze, index, seq scan, query plan, database, latency, timeout, slow
tools: query
---

The usual wrong move is adding an index because the query is slow. Read the plan first:
many slow queries have a cause an index does not fix. Everything here is read-only.
Send `SELECT` and `EXPLAIN` through `query`, and nothing else.

1. **Get the exact SQL and its parameters.** The same query with different literals can
   get a different plan. If you only have an ORM call, ask for the SQL it generates.
2. **Plan without executing:** `EXPLAIN (FORMAT JSON) <query>`. Use
   `EXPLAIN (ANALYZE, BUFFERS)` only when the statement is a `SELECT` that is safe to
   run — ANALYZE really executes it. For an `INSERT`, `UPDATE` or `DELETE`, do not
   ANALYZE; reason from the plain plan and say so.
3. **Find the expensive node:** the largest *own* actual time, not the cumulative one.
   Then compare estimated rows with actual rows. A gap of 10x or more points at stale
   statistics: the fix is `ANALYZE <table>`, not an index. You cannot run it — recommend
   it.
4. **Read the shape.**
   - Seq Scan on a big table with a selective filter: an index candidate.
   - Nested Loop with a huge inner loop count: join order, or no index on the join key.
   - Sort spilling to disk ("external merge"): `work_mem`, or an index matching the
     `ORDER BY`.
   - Many shared reads and few hits: a cold cache, not a bad plan.
5. **Check the facts an index would rest on:** table size (`pg_class.reltuples`), the
   indexes that exist (`pg_indexes`), and how selective the column is (`pg_stats`). An
   index on a low-selectivity column, such as a status flag, will not be used.
6. **Propose one change** with its evidence, the expected effect, and its cost (write
   overhead, disk size). Give a `CREATE INDEX CONCURRENTLY` statement as text for a human
   to run.

The plan you see is this database's plan today, not production under load — a different
data size can change it. Say "expected to improve", never "will", for anything you did not
measure.
