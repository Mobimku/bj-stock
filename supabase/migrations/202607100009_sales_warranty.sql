create table public.sales (
  id_invoice text primary key,
  id_unit text not null unique references public.units(id_unit),
  id_customer uuid not null references public.customers(id_customer),
  harga_jual numeric(14, 2) not null check (harga_jual > 0),
  margin numeric(14, 2) not null,
  channel text not null check (channel in ('Offline', 'Marketplace', 'Instagram', 'TikTok', 'WA')),
  metode_bayar text not null check (metode_bayar in ('Tunai', 'Transfer', 'Cicilan')),
  tanggal_transaksi date not null default current_date
);

create table public.warranty (
  id_garansi uuid primary key default gen_random_uuid(),
  id_unit text not null references public.units(id_unit),
  tanggal_mulai date not null,
  tanggal_berakhir date not null check (tanggal_berakhir >= tanggal_mulai),
  status text not null default 'Aktif' check (status in ('Aktif', 'Habis'))
);

create table public.warranty_claim (
  id_klaim uuid primary key default gen_random_uuid(),
  id_garansi uuid not null references public.warranty(id_garansi),
  tanggal date not null default current_date,
  keluhan text not null check (btrim(keluhan) <> ''),
  tindakan text,
  biaya numeric(14, 2) not null default 0 check (biaya >= 0)
);

create index sales_id_customer_idx on public.sales(id_customer);
create index warranty_id_unit_idx on public.warranty(id_unit);
create index warranty_claim_id_garansi_idx on public.warranty_claim(id_garansi);

alter table public.sales enable row level security;
alter table public.warranty enable row level security;
alter table public.warranty_claim enable row level security;

grant select on public.sales, public.warranty, public.warranty_claim to authenticated;

create policy "authenticated users read sales"
on public.sales for select to authenticated
using (public.current_user_role() in ('admin', 'teknisi'));

create policy "authenticated users read warranties"
on public.warranty for select to authenticated
using (public.current_user_role() in ('admin', 'teknisi'));

create policy "authenticated users read warranty claims"
on public.warranty_claim for select to authenticated
using (public.current_user_role() in ('admin', 'teknisi'));

create or replace function public.enforce_unit_status_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = old.status then
    return new;
  end if;

  if (old.status = 'Masuk' and new.status = 'QC')
    or (old.status = 'QC' and new.status = 'Ready')
    or (old.status = 'Ready' and new.status = 'Listed')
    or (old.status in ('Ready', 'Listed') and new.status = 'Terjual'
      and current_setting('app.sales_flow', true) = 'on') then
    new.updated_at := now();
    return new;
  end if;

  raise exception 'Transisi status unit dari % ke % tidak diizinkan', old.status, new.status;
end;
$$;

create function public.prepare_sale()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  unit_status text;
  unit_capital numeric;
begin
  select status, total_modal
  into unit_status, unit_capital
  from public.units
  where id_unit = new.id_unit
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Unit tidak ditemukan';
  end if;
  if unit_status not in ('Ready', 'Listed') then
    raise exception 'Unit harus berstatus Ready atau Listed untuk dijual';
  end if;

  new.margin := new.harga_jual - unit_capital;
  return new;
end;
$$;

create function public.complete_sale()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform set_config('app.sales_flow', 'on', true);
  update public.units set status = 'Terjual' where id_unit = new.id_unit;
  perform set_config('app.sales_flow', 'off', true);

  insert into public.warranty (id_unit, tanggal_mulai, tanggal_berakhir)
  values (new.id_unit, new.tanggal_transaksi, new.tanggal_transaksi + 30);

  return new;
end;
$$;

create trigger prepare_sale
before insert on public.sales
for each row execute function public.prepare_sale();

create trigger complete_sale
after insert on public.sales
for each row execute function public.complete_sale();

create function public.create_sale(
  p_id_unit text,
  p_id_customer uuid,
  p_customer_name text,
  p_customer_wa text,
  p_customer_segment text,
  p_customer_source text,
  p_harga_jual numeric,
  p_channel text,
  p_metode_bayar text,
  p_tanggal_transaksi date
)
returns public.sales
language plpgsql
security definer
set search_path = ''
as $$
declare
  customer_id uuid := p_id_customer;
  month_code text := to_char(p_tanggal_transaksi, 'YYMM');
  next_number integer;
  new_sale public.sales;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat membuat transaksi penjualan';
  end if;

  if customer_id is not null then
    perform 1 from public.customers where id_customer = customer_id;
    if not found then
      raise exception using errcode = 'P0002', message = 'Customer tidak ditemukan';
    end if;
  else
    if nullif(btrim(p_customer_name), '') is null then
      raise exception 'Nama customer wajib diisi';
    end if;

    if nullif(btrim(p_customer_wa), '') is not null then
      insert into public.customers (nama, kontak_wa, segmen, sumber_lead)
      values (
        btrim(p_customer_name), btrim(p_customer_wa), p_customer_segment, p_customer_source
      )
      on conflict (kontak_wa) do update
      set nama = excluded.nama,
          segmen = coalesce(excluded.segmen, customers.segmen),
          sumber_lead = coalesce(excluded.sumber_lead, customers.sumber_lead)
      returning id_customer into customer_id;
    else
      insert into public.customers (nama, segmen, sumber_lead)
      values (btrim(p_customer_name), p_customer_segment, p_customer_source)
      returning id_customer into customer_id;
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtext('invoice:' || month_code));

  select coalesce(max((regexp_match(id_invoice, '([0-9]+)$'))[1]::integer), 0) + 1
  into next_number
  from public.sales
  where id_invoice like 'INV-' || month_code || '-%';

  if next_number > 999 then
    raise exception 'Nomor invoice bulanan sudah mencapai batas 999';
  end if;

  insert into public.sales (
    id_invoice, id_unit, id_customer, harga_jual, margin, channel, metode_bayar,
    tanggal_transaksi
  ) values (
    'INV-' || month_code || '-' || lpad(next_number::text, 3, '0'),
    p_id_unit, customer_id, p_harga_jual, 0, p_channel, p_metode_bayar,
    p_tanggal_transaksi
  )
  returning * into new_sale;

  return new_sale;
end;
$$;

create function public.refresh_unit_warranty(p_id_unit text)
returns setof public.warranty
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.current_user_role() is distinct from 'admin'
    and public.current_user_role() is distinct from 'teknisi' then
    raise exception 'Sesi login tidak diizinkan';
  end if;

  update public.warranty
  set status = 'Habis'
  where id_unit = p_id_unit and status = 'Aktif' and current_date > tanggal_berakhir;

  return query
  select * from public.warranty
  where id_unit = p_id_unit
  order by tanggal_mulai desc
  limit 1;
end;
$$;

create function public.create_warranty_claim(
  p_id_unit text,
  p_tanggal date,
  p_keluhan text,
  p_tindakan text,
  p_biaya numeric
)
returns public.warranty_claim
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_warranty public.warranty;
  new_claim public.warranty_claim;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat mencatat klaim garansi';
  end if;

  select * into current_warranty
  from public.warranty
  where id_unit = p_id_unit
  order by tanggal_mulai desc
  limit 1
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Garansi tidak ditemukan';
  end if;
  if current_warranty.status <> 'Aktif' or current_date > current_warranty.tanggal_berakhir then
    raise exception 'Garansi sudah habis';
  end if;

  insert into public.warranty_claim (id_garansi, tanggal, keluhan, tindakan, biaya)
  values (
    current_warranty.id_garansi,
    p_tanggal,
    btrim(p_keluhan),
    nullif(btrim(p_tindakan), ''),
    p_biaya
  )
  returning * into new_claim;

  return new_claim;
end;
$$;

revoke all on function public.prepare_sale() from public;
revoke all on function public.complete_sale() from public;
revoke all on function public.create_sale(text, uuid, text, text, text, text, numeric, text, text, date) from public;
revoke all on function public.refresh_unit_warranty(text) from public;
revoke all on function public.create_warranty_claim(text, date, text, text, numeric) from public;

grant execute on function public.create_sale(text, uuid, text, text, text, text, numeric, text, text, date) to authenticated;
grant execute on function public.refresh_unit_warranty(text) to authenticated;
grant execute on function public.create_warranty_claim(text, date, text, text, numeric) to authenticated;
