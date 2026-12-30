-- Bežná cena za kg / l / ks v každom zaradení krajiny (medián za posledných N dní).
-- Editor ju používa ako záložnú kontrolu ceny, keď produkt ešte nemá vlastnú
-- históriu (napr. 14,90 namiesto 149,90 Kč za víno). Počíta sa v databáze →
-- editor stiahne len pár kB (nie desaťtisíce riadkov).
-- Len service_role (editor); appka (anon) funkciu volať nemôže.
create or replace function public.cap_placement_unit_medians(p_country text, p_days int default 150)
returns table(placement text, subcategory text, base text, med numeric, n int)
language sql
stable
security definer
set search_path = public
as $$
  select
    m.placement,
    m.subcategory,
    case when lower(m.unit) in ('g','kg') then 'w'
         when lower(m.unit) in ('ml','l') then 'v'
         when lower(m.unit) = 'ks' then 'p' end as base,
    percentile_cont(0.5) within group (order by replace(m.price_sale_unit, ',', '.')::numeric)::numeric as med,
    count(*)::int as n
  from public.master_products_v2 m
  where m.country = p_country
    and m.created_at >= now() - make_interval(days => p_days)
    and coalesce(m.placement, '') <> ''
    and m.price_sale_unit ~ '^[0-9]+([.,][0-9]+)?$'
    and lower(m.unit) in ('g','kg','ml','l','ks')
  group by 1, 2, 3
  having count(*) >= 8;
$$;
revoke all on function public.cap_placement_unit_medians(text, int) from public, anon, authenticated;
grant execute on function public.cap_placement_unit_medians(text, int) to service_role;

-- Zrušenie: drop function public.cap_placement_unit_medians(text, int);
