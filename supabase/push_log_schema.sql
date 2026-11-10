-- ===========================================================================
-- push_log: ľahký záznam ODOSLANÝCH notifikácií (z editora, letáky, recepty,
-- naplánované). Slúži na dohľadanie „prišlo/neprišlo“ — kedy, kam, s akým
-- textom a či ju Firebase prijal. Riadky staršie ako 7 dní sa mažú samé pri
-- každom zápise (žiadny cron netreba). Strážny pes sem NEpíše (má vlastný
-- watchdog_push_log).
--
-- Spustiť raz v Supabase → SQL Editor.
-- ===========================================================================
create table if not exists public.push_log (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  source      text not null,          -- editor | flyer | scheduled
  target      text not null,          -- topic deals_sk / "tokeny" / "test zariadenie"
  country     text,
  type        text,                   -- flyer / recipe / catalog_recipe / ...
  title       text,
  body        text,
  ok          boolean not null,
  recipients  integer,                -- pri letákoch: počet zariadení
  sent        integer,                -- koľko Firebase prijal
  failed      integer,
  error       text,
  message_id  text
);

create index if not exists push_log_created_at_idx on public.push_log (created_at desc);

-- Len service role (editor / edge funkcie). Appka sem nevidí.
alter table public.push_log enable row level security;
