-- Preserve the public catalog RPC contract while sourcing photos from the selected complete set.
create or replace function public.get_catalog_units()
returns table (
  id_unit text,
  brand text,
  model text,
  spek_saat_ini text,
  kondisi_fungsi text,
  harga_listing numeric,
  foto_url text[],
  updated_at timestamptz
)
language sql
security definer
stable
set search_path = ''
as $$
  select
    u.id_unit,
    u.brand,
    u.model,
    u.spek_saat_ini,
    u.kondisi_fungsi,
    u.harga_listing,
    photos.foto_url,
    u.updated_at
  from public.units u
  left join lateral (
    select array_agg(p.public_url order by p.position) as foto_url
    from public.unit_photo_sets s
    join public.unit_photos p on p.id_set = s.id_set
    where s.id_unit = u.id_unit
      and s.is_selected
    group by s.id_set
    having count(*) = 4
      and count(distinct p.position) = 4
      and min(p.position) = 1
      and max(p.position) = 4
  ) photos on true
  where u.status = 'Listed' and u.harga_listing is not null
  order by u.updated_at desc, u.id_unit;
$$;

create or replace function public.get_catalog_unit(p_id_unit text)
returns table (
  id_unit text,
  brand text,
  model text,
  spek_saat_ini text,
  kondisi_fungsi text,
  harga_listing numeric,
  foto_url text[],
  status text,
  tanggal_masuk date
)
language sql
security definer
stable
set search_path = ''
as $$
  select
    u.id_unit,
    u.brand,
    u.model,
    u.spek_saat_ini,
    u.kondisi_fungsi,
    u.harga_listing,
    photos.foto_url,
    u.status,
    u.tanggal_masuk
  from public.units u
  left join lateral (
    select array_agg(p.public_url order by p.position) as foto_url
    from public.unit_photo_sets s
    join public.unit_photos p on p.id_set = s.id_set
    where s.id_unit = u.id_unit
      and s.is_selected
    group by s.id_set
    having count(*) = 4
      and count(distinct p.position) = 4
      and min(p.position) = 1
      and max(p.position) = 4
  ) photos on true
  where u.id_unit = p_id_unit
    and u.status = 'Listed'
    and u.harga_listing is not null;
$$;

revoke all on function public.get_catalog_units() from public;
revoke all on function public.get_catalog_unit(text) from public;
grant execute on function public.get_catalog_units() to anon, authenticated;
grant execute on function public.get_catalog_unit(text) to anon, authenticated;
