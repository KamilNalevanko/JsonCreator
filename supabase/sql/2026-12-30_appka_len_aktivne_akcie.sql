-- 30.12.2026: appka (verejný kľúč anon) vidí v master_products_v2 len produkty v akcii
-- alebo budúce (date_to >= dnes-2). Editor, zálohy a serverové funkcie (service_role) vidia všetko.
-- Dôvod: AI Katka a recepty sťahovali celú históriu (110k riadkov) a v telefóne 92 % zahodili → egress.
-- VRÁTENIE: alter policy "public read only" on public.master_products_v2 using (true);

-- Dátum "DD.MM.YYYY" alebo "YYYY-MM-DD" → date, bez výnimiek (zlý formát → null).
create or replace function public.cap_parse_date(d text) returns date
language sql immutable parallel safe set search_path = '' as $$
  select case
    when d ~ '^\s*([1-9]|0[1-9]|[12][0-9]|3[01])\.([1-9]|0[1-9]|1[0-2])\.(19|20)[0-9]{2}\s*$' then
      make_date(split_part(btrim(d), '.', 3)::int, split_part(btrim(d), '.', 2)::int, 1)
        + (split_part(btrim(d), '.', 1)::int - 1)
    when d ~ '^\s*(19|20)[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])' then
      make_date(substr(btrim(d), 1, 4)::int, substr(btrim(d), 6, 2)::int, 1)
        + (substr(btrim(d), 9, 2)::int - 1)
  end
$$;

alter policy "public read only" on public.master_products_v2
  using (coalesce(public.cap_parse_date(date_to) >= current_date - 2, true));
