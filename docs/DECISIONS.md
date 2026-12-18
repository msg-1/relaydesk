# Architecture decisions

Each record says what we decided, why, and what it costs us. Newest at the bottom. A record is never edited after the fact; a later record supersedes it.

## ADR-001: Monorepo with pnpm workspaces (2026-12-18)

**Decision.** One repo. TypeScript packages live under `apps/` and `services/` as pnpm workspaces. Python services join through a uv workspace when the first one lands.
**Why.** Schema, API contracts and services change together. One CI run tests them together.
**Cost.** CI must filter by changed paths once the repo grows, or every push runs everything.

## ADR-002: Postgres is the system of record, with pgvector and full-text search (2026-12-18)

**Decision.** Tenants, documents, chunks and their embeddings live in one Postgres. Qdrant appears only in the Phase 5 benchmark.
**Why.** One transaction covers a document and its chunks. Row-level security protects vectors like any other row. One less service to run on a 16 GB server.
**Cost.** pgvector's HNSW index applies filters after the search. With large tenants on a shared table that can return fewer results than asked. We set `hnsw.iterative_scan` and will measure this against Qdrant in Phase 5.

## ADR-003: Tenant isolation through row-level security, failing closed (2026-12-18)

**Decision.** Every tenant table has `enable` and `force row level security` with a policy on `app_tenant()`. The app runs as `relaydesk_app`, which owns nothing and cannot bypass RLS. Each request sets `app.tenant_id` with `set_config(..., true)`, which lasts for one transaction only.
**Why.** A forgotten `where tenant_id = ?` must not leak data. If the tenant is missing, the query errors instead of returning every tenant's rows.
**Cost.** All queries must run inside a transaction. Cross-tenant jobs (the outbox relay, analytics) need their own role, created when they are built.
**Proof.** `services/core-api/test/tenant-isolation.test.ts`. With RLS switched off on `chunks`, 4 of its 6 tests fail.

## ADR-004: Embeddings have 768 dimensions (2026-12-18)

**Decision.** `vector(768)`.
**Why.** Local `nomic-embed-text` (free, through Ollama) produces 768. OpenAI's text-embedding-3 models and Gemini's embedding model can be asked for 768. Any of them fits the same column.
**Cost.** Same size does not mean same space. Changing the embedding model means re-embedding every chunk. The `chunks` table will get a model column when a second model is actually used.

## ADR-005: Hybrid search with reciprocal rank fusion, in one SQL function (2026-12-18)

**Decision.** `hybrid_search()` takes the top 20 from vector similarity and the top 20 from full-text search, and scores each chunk `sum(1 / (60 + rank))`.
**Why.** Vectors miss exact codes such as `BRW-4012`. Keywords miss paraphrases. The two raw scores are on unrelated scales, but rank positions can be compared. One function keeps the logic in one place for both the Node and Python services, and it runs under the caller's RLS.
**Cost.** The vector half always returns the tenant's nearest chunks, relevant or not. The "I don't know" behaviour needs a relevance threshold, which we will set from eval data.

## ADR-006: Zero-cost runtime on the Z800 (2026-12-18)

**Decision.** Everything runs on the Z800 home server and is public through a Tailscale Funnel `ts.net` address. No AWS account, no paid domain.
**Consequences.**
- Terraform still earns its place without a cloud. It will manage the GitHub repo settings, the Tailscale access policy and the k3s workloads (Phase 4), with state on the Z800.
- Object storage is MinIO on the Z800, not S3.
- Default models are free. Ollama runs locally and Gemini has a free API tier. The Claude and OpenAI adapters are built and tested against recorded responses, and switch on when an API key is present.
- GitHub Actions cannot reach a home server, and a self-hosted runner on a public repo lets fork pull requests run code on it. Deploys will be pulled by the server (Flux in Phase 4).

## ADR-007: Envoy Gateway instead of Kong (2026-12-18)

**Decision.** Use Envoy Gateway (Kubernetes Gateway API) at the edge, from Phase 4.
**Why.** Kong stopped publishing open-source images after 3.9 (March 2025), so a Kong setup would be frozen on an old release. Envoy Gateway does JWT checks against a key set and Redis-backed rate limits.
**Cost.** It needs Kubernetes. Until Phase 4, `core-api` does JWT checks and Redis rate limits itself.

## ADR-008: Langfuse Cloud Hobby for LLM traces (2026-12-18)

**Decision.** Send LLM traces to Langfuse Cloud's free plan (50k units a month, 30 days of data).
**Why.** Self-hosting Langfuse needs its own ClickHouse, Postgres, Redis and object store, which would take most of the Z800's memory.
**Cost.** Traces leave the server. Only the demo tenants' data is sent.

## ADR-009: No LLM inference on the Z800 (2026-12-18)

**Decision.** The Z800 runs the platform (Postgres, Redis, services). Models run elsewhere: Gemini's free API tier for the public demo, Ollama on the M4 Mac for local development and the "local Llama" provider.
**Why.** The Z800's CPUs are Xeon X5550 (2009, Nehalem). They have SSE4.2 but no AVX or AVX2, which local inference engines rely on for usable speed. Embedding a document set or generating an answer there would take minutes.
**Cost.** The public demo depends on a third-party free tier and its rate limits. The provider interface makes this a config switch, and the demo page will say which model answered. Any prebuilt Python wheel that assumes AVX (some ML libraries do) must stay off the Z800 as well, so the server's `ai-service` image carries no local model code.
