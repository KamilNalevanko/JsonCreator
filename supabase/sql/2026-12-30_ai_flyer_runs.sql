-- Záznam opráv z editora: jeden riadok na nahratý leták.
-- Čo navrhla AI vs. čo zákazník nahral (zmazané / pridané / opravené + rozdiely).
-- Prístup len cez service_role (editor). Appka (anon) k tabuľke nemá prístup.
create table if not exists public.ai_flyer_runs (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  country text not null,
  shop text not null,
  date_from text,
  n_ai int not null default 0,
  n_saved int not null default 0,
  n_added int not null default 0,
  n_deleted int not null default 0,
  n_edited int not null default 0,
  changes jsonb not null default '[]'::jsonb
);
alter table public.ai_flyer_runs enable row level security;
-- žiadna policy = anon/authenticated nevidia nič; service_role RLS obchádza
create index if not exists ai_flyer_runs_shop_idx on public.ai_flyer_runs (country, shop, created_at desc);

-- Zrušenie (ak by bolo treba):  drop table public.ai_flyer_runs;
