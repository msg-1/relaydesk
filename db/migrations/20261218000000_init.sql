-- migrate:up

create extension if not exists vector;

-- The app runs as this role. It owns nothing and has no BYPASSRLS, so every policy applies to it.
-- Ops grants LOGIN and a password outside migrations, so no secret lives in git.
do $$ begin
  if not exists (select from pg_roles where rolname = 'relaydesk_app') then
    create role relaydesk_app nologin;
  end if;
end $$;

-- One source of truth for "which tenant is this transaction for".
-- Fails closed: unset raises "unrecognized configuration parameter", reset-to-empty raises a uuid cast error.
create function app_tenant() returns uuid
language sql stable
as $$ select current_setting('app.tenant_id')::uuid $$;

create table tenants (
  id         uuid primary key default gen_random_uuid(),
  slug       text not null unique,
  name       text not null,
  created_at timestamptz not null default now()
);

create table documents (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants (id) on delete cascade,
  title      text not null,
  source_uri text,
  status     text not null default 'pending' check (status in ('pending', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  unique (id, tenant_id) -- target for the composite FK below
);

create table chunks (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null,
  document_id uuid not null,
  ordinal     int not null,
  content     text not null,
  embedding   vector(768) not null, -- 768 works across nomic-embed-text, Gemini and OpenAI (see ADR-004)
  tsv         tsvector generated always as (to_tsvector('english', content)) stored,
  -- tenant_id is copied onto chunks so the policy needs no join; this FK stops it drifting from its document.
  foreign key (document_id, tenant_id) references documents (id, tenant_id) on delete cascade,
  unique (document_id, ordinal)
);

create index on documents (tenant_id);
create index on chunks (tenant_id);
create index on chunks using hnsw (embedding vector_cosine_ops);
create index on chunks using gin (tsv);

alter table tenants   enable row level security;
alter table tenants   force  row level security;
alter table documents enable row level security;
alter table documents force  row level security;
alter table chunks    enable row level security;
alter table chunks    force  row level security;

-- A policy with only USING also checks writes, so inserting another tenant's row is rejected.
create policy tenant_isolation on tenants   using (id = app_tenant());
create policy tenant_isolation on documents using (tenant_id = app_tenant());
create policy tenant_isolation on chunks    using (tenant_id = app_tenant());

grant select on tenants to relaydesk_app;
grant select, insert, update, delete on documents, chunks to relaydesk_app;

-- Hybrid retrieval: vector similarity + full-text, merged by reciprocal rank fusion (ADR-005).
-- Runs as the caller (security invoker), so RLS limits it to the current tenant.
create function hybrid_search(
  query_embedding vector(768),
  query_text      text,
  match_count     int default 8,
  candidates      int default 20,
  rrf_k           int default 60
)
returns table (chunk_id bigint, document_id uuid, content text, score double precision)
language sql stable
-- With a tenant filter, a plain HNSW scan can return fewer than `candidates` rows; keep scanning instead.
set hnsw.iterative_scan = relaxed_order
as $$
  with semantic as (
    select id, row_number() over (order by embedding <=> query_embedding) as r
    from chunks
    order by embedding <=> query_embedding
    limit candidates
  ),
  keyword as (
    select id, row_number() over (order by ts_rank_cd(tsv, q) desc) as r
    from chunks, websearch_to_tsquery('english', query_text) as q
    where tsv @@ q
    order by ts_rank_cd(tsv, q) desc
    limit candidates
  ),
  fused as (
    select id, sum(1.0 / (rrf_k + r))::float8 as score
    from (select id, r from semantic union all select id, r from keyword) as both_lists
    group by id
  )
  select c.id, c.document_id, c.content, f.score
  from fused f
  join chunks c on c.id = f.id
  order by f.score desc, c.id
  limit match_count
$$;

grant execute on function app_tenant(), hybrid_search(vector, text, int, int, int) to relaydesk_app;

-- migrate:down

drop function hybrid_search(vector, text, int, int, int);
drop table chunks;
drop table documents;
drop table tenants;
drop function app_tenant();
