# relaydesk

A multi-tenant AI support platform. A company uploads its help docs. Its customers get answers with citations, an agent that can take real actions behind human approval, and a smooth handoff to a live person when the AI isn't sure.

Working name. Status: Phase 1 in progress.

## What works today

- Postgres schema for tenants, documents and chunks with 768-dimension embeddings.
- Tenant isolation enforced by the database through row-level security, failing closed.
- Hybrid retrieval (vector + full-text, reciprocal rank fusion) in one SQL function.

## Run it

```sh
cp .env.example .env          # set POSTGRES_PASSWORD
docker compose up -d          # Postgres + pgvector, then migrations
pnpm install
DATABASE_ADMIN_URL=postgres://postgres:<password>@localhost:5432/postgres pnpm test
```

## Docs

- [Architecture decisions](docs/DECISIONS.md)
- [Learning log](docs/LEARNING.md)
