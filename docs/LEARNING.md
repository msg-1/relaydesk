# Learning log

One entry per working session: what we built, the ideas behind it, what surprised us, and the quiz.

## 2026-12-18: Postgres as the AI data layer

**Built.** The first schema (`db/migrations/20261218000000_init.sql`), the `hybrid_search()` function, and 6 tests that run against a real Postgres with pgvector 0.8.1.

**Ideas.**
- An embedding is a list of numbers that places text by meaning. Close vectors mean similar meaning. `<=>` is cosine distance.
- HNSW is a graph index for "find the nearest vectors" fast. It is approximate. It can miss a true neighbour in exchange for speed.
- Hybrid search runs vector and keyword search and merges them by rank (reciprocal rank fusion), because their raw scores are not comparable.
- Row-level security makes Postgres add the tenant filter to every query. Three details make it safe. It fails closed. The setting lasts for one transaction only, which matters with connection pools. The app role must not own the tables or have `BYPASSRLS`.

**Surprises (measured, not guessed).**
1. The vector half of hybrid search always returns something. Asking tenant A for "zanzibar" returned A's two unrelated chunks. That's correct isolation, but it means "I don't know" needs a score threshold.
2. For a small tenant, the planner filtered by `tenant_id` first and sorted exactly, without touching the HNSW index (seen with `EXPLAIN`). The HNSW-plus-filter problem only shows up when the planner picks the vector index, which happens with large tenants. A test that tried to show it was really testing the planner's choice, so we deleted it. Phase 5 measures it at realistic size.
3. A test that never fails proves nothing. We switched RLS off on `chunks` and 4 of the 6 tests failed, as they should.

**Quiz (answer in chat).**
1. A customer asks "where is order BRW-10423?" Which half of the hybrid search finds the right chunk, and why does the other half struggle?
2. Why does RRF use rank positions instead of adding the two scores?
3. You set `app.tenant_id` with `false` (session-wide) instead of `true`. What bug would a user see under load?
4. The app connects as the role that ran the migrations, and the table lacks `force row level security`. What happens to isolation?
5. Why does `chunks` carry its own `tenant_id`, and what stops it disagreeing with its document's tenant?
