alter table public.sales
add column durasi_garansi_hari integer not null default 30
check (durasi_garansi_hari > 0);

create table public.app_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

insert into public.app_settings (key, value) values
  ('default_warranty_unit_days', '30'),
  ('default_warranty_service_days', '7');

alter table public.app_settings enable row level security;
grant select, insert, update, delete on public.app_settings to authenticated;

create policy "authenticated users read app settings"
on public.app_settings for select to authenticated
using (public.current_user_role() in ('admin', 'teknisi'));

create policy "admins manage app settings"
on public.app_settings for all to authenticated
using (public.current_user_role() = 'admin')
with check (public.current_user_role() = 'admin');

create or replace function public.complete_sale()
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
  values (
    new.id_unit,
    new.tanggal_transaksi,
    new.tanggal_transaksi + new.durasi_garansi_hari
  );

  return new;
end;
$$;

drop function public.create_sale(text, uuid, text, text, text, text, numeric, text, text, date);
drop function public.create_sale_before_crm(text, uuid, text, text, text, text, numeric, text, text, date);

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
  p_tanggal_transaksi date,
  p_durasi_garansi_hari integer
)
returns public.sales
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_wa text := public.normalize_whatsapp(p_customer_wa);
  customer_id uuid := p_id_customer;
  month_code text := to_char(p_tanggal_transaksi, 'YYMM');
  next_number integer;
  new_sale public.sales;
begin
  if public.current_user_role() is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat membuat transaksi penjualan';
  end if;

  if p_durasi_garansi_hari is null or p_durasi_garansi_hari <= 0 then
    raise exception 'Durasi garansi wajib lebih dari 0 hari';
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

    if normalized_wa is not null then
      perform pg_advisory_xact_lock(hashtext('customer:' || normalized_wa));

      insert into public.customers (nama, kontak_wa, segmen, sumber_lead)
      values (btrim(p_customer_name), normalized_wa, p_customer_segment, p_customer_source)
      on conflict (kontak_wa) do update set kontak_wa = excluded.kontak_wa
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
    tanggal_transaksi, durasi_garansi_hari
  ) values (
    'INV-' || month_code || '-' || lpad(next_number::text, 3, '0'),
    p_id_unit, customer_id, p_harga_jual, 0, p_channel, p_metode_bayar,
    p_tanggal_transaksi, p_durasi_garansi_hari
  )
  returning * into new_sale;

  return new_sale;
end;
$$;

revoke all on function public.complete_sale() from public;
revoke all on function public.create_sale(text, uuid, text, text, text, text, numeric, text, text, date, integer) from public;
grant execute on function public.create_sale(text, uuid, text, text, text, text, numeric, text, text, date, integer) to authenticated;
