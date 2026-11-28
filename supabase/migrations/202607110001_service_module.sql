create table public.service_orders (
  id_servis text primary key,
  public_token uuid not null unique default gen_random_uuid(),
  id_unit text references public.units(id_unit),
  id_customer uuid not null references public.customers(id_customer),
  id_klaim uuid unique references public.warranty_claim(id_klaim),
  jenis_servis text not null check (jenis_servis in ('Repair', 'Install', 'Cleaning')),
  brand_model text not null check (btrim(brand_model) <> ''),
  keluhan text not null check (btrim(keluhan) <> ''),
  diagnosa text,
  tindakan text,
  biaya_jasa numeric(14, 2) not null default 0 check (biaya_jasa >= 0),
  biaya_part numeric(14, 2) not null default 0 check (biaya_part >= 0),
  total_biaya numeric(14, 2) generated always as (biaya_jasa + biaya_part) stored,
  status text not null default 'Diterima'
    check (status in ('Diterima', 'Diagnosa', 'Dikerjakan', 'Selesai', 'Diambil')),
  garansi_servis_hari integer not null default 7 check (garansi_servis_hari between 1 and 365),
  tanggal_masuk date not null default current_date,
  estimasi_selesai date,
  tanggal_selesai date,
  tanggal_diambil date,
  qr_payload text not null,
  check (id_klaim is null or id_unit is not null),
  check (estimasi_selesai is null or estimasi_selesai >= tanggal_masuk),
  check (tanggal_selesai is null or tanggal_selesai >= tanggal_masuk),
  check (
    tanggal_diambil is null
    or (tanggal_selesai is not null and tanggal_diambil >= tanggal_selesai)
  )
);

create table public.service_part_log (
  id_log uuid primary key default gen_random_uuid(),
  id_servis text not null references public.service_orders(id_servis),
  id_part text not null references public.bank_stock(id_part),
  biaya numeric(14, 2) not null check (biaya >= 0),
  tanggal date not null default current_date
);

create index service_orders_id_unit_idx on public.service_orders(id_unit);
create index service_orders_id_customer_idx on public.service_orders(id_customer);
create index service_orders_status_idx on public.service_orders(status);
create index service_part_log_id_servis_idx on public.service_part_log(id_servis);
create index service_part_log_id_part_idx on public.service_part_log(id_part);

alter table public.service_orders enable row level security;
alter table public.service_part_log enable row level security;

grant select on public.service_orders, public.service_part_log to authenticated;

create policy "authenticated users read service orders"
on public.service_orders for select to authenticated
using (public.current_user_role() in ('admin', 'teknisi'));

create policy "authenticated users read service part logs"
on public.service_part_log for select to authenticated
using (public.current_user_role() in ('admin', 'teknisi'));

create function public.validate_service_claim_link()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  claim_unit text;
begin
  if new.id_klaim is null then
    return new;
  end if;

  select w.id_unit into claim_unit
  from public.warranty_claim wc
  join public.warranty w on w.id_garansi = wc.id_garansi
  where wc.id_klaim = new.id_klaim;

  if not found then
    raise exception using errcode = 'P0002', message = 'Klaim garansi tidak ditemukan';
  end if;
  if new.id_unit is distinct from claim_unit then
    raise exception 'Klaim garansi tidak sesuai dengan unit servis';
  end if;

  return new;
end;
$$;

create function public.set_service_order_derived_fields()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  select coalesce(sum(biaya), 0)
  into new.biaya_part
  from public.service_part_log
  where id_servis = new.id_servis;

  new.qr_payload := '/s/' || new.id_servis || '-' || new.public_token::text;
  return new;
end;
$$;

create function public.enforce_service_status_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = old.status then
    if new.tanggal_selesai is distinct from old.tanggal_selesai
      or new.tanggal_diambil is distinct from old.tanggal_diambil then
      raise exception 'Tanggal status servis tidak boleh diubah manual';
    end if;
    return new;
  end if;

  new.tanggal_selesai := old.tanggal_selesai;
  new.tanggal_diambil := old.tanggal_diambil;

  if old.status = 'Diterima' and new.status = 'Diagnosa' then
    if nullif(btrim(new.diagnosa), '') is null then
      raise exception 'Diagnosa wajib diisi';
    end if;
  elsif old.status = 'Diagnosa' and new.status = 'Dikerjakan' then
    if nullif(btrim(new.tindakan), '') is null then
      raise exception 'Tindakan wajib diisi';
    end if;
  elsif old.status = 'Dikerjakan' and new.status = 'Selesai' then
    new.tanggal_selesai := (now() at time zone 'Asia/Jakarta')::date;
  elsif old.status = 'Selesai' and new.status = 'Diambil' then
    if public.current_user_role() is not null
      and public.current_user_role() is distinct from 'admin' then
      raise exception 'Hanya admin yang dapat menyerahkan unit servis';
    end if;
    new.tanggal_diambil := (now() at time zone 'Asia/Jakarta')::date;
  else
    raise exception 'Transisi status servis dari % ke % tidak diizinkan', old.status, new.status;
  end if;

  return new;
end;
$$;

create trigger validate_service_claim_link
before insert or update of id_unit, id_klaim on public.service_orders
for each row execute function public.validate_service_claim_link();

create trigger set_service_order_derived_fields
before insert or update of biaya_part, qr_payload on public.service_orders
for each row execute function public.set_service_order_derived_fields();

create trigger enforce_service_status_transition
before update of status, tanggal_selesai, tanggal_diambil on public.service_orders
for each row execute function public.enforce_service_status_transition();

create function public.create_service_order(
  p_id_unit text,
  p_id_customer uuid,
  p_customer_name text,
  p_customer_wa text,
  p_customer_segment text,
  p_customer_source text,
  p_jenis_servis text,
  p_brand_model text,
  p_keluhan text,
  p_tanggal_masuk date,
  p_estimasi_selesai date,
  p_garansi_servis_hari integer,
  p_create_claim boolean
)
returns public.service_orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  app_role text := public.current_user_role();
  customer_id uuid := p_id_customer;
  device_label text;
  month_code text := to_char(p_tanggal_masuk, 'YYMM');
  next_number integer;
  service_id text;
  warranty_id uuid;
  claim_id uuid;
  new_order public.service_orders;
  business_date date := (now() at time zone 'Asia/Jakarta')::date;
begin
  if app_role is distinct from 'admin' and app_role is distinct from 'teknisi' then
    raise exception 'Role tidak diizinkan membuat order servis';
  end if;
  if p_create_claim and app_role is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat membuat servis klaim garansi';
  end if;
  if p_tanggal_masuk > business_date then
    raise exception 'Tanggal masuk servis tidak boleh di masa depan';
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
      on conflict (kontak_wa) do nothing
      returning id_customer into customer_id;

      if customer_id is null then
        select id_customer into customer_id
        from public.customers
        where kontak_wa = btrim(p_customer_wa);
      end if;
    else
      insert into public.customers (nama, segmen, sumber_lead)
      values (btrim(p_customer_name), p_customer_segment, p_customer_source)
      returning id_customer into customer_id;
    end if;
  end if;

  if p_id_unit is not null then
    select concat_ws(' ', brand, model) into device_label
    from public.units
    where id_unit = p_id_unit;

    if not found then
      raise exception using errcode = 'P0002', message = 'Unit tidak ditemukan';
    end if;
  else
    device_label := nullif(btrim(p_brand_model), '');
    if device_label is null then
      raise exception 'Brand/model wajib diisi untuk servis customer luar';
    end if;
    if p_create_claim then
      raise exception 'Servis customer luar tidak dapat menjadi klaim garansi unit';
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtext('service:' || month_code));

  select coalesce(max((regexp_match(id_servis, '([0-9]+)$'))[1]::integer), 0) + 1
  into next_number
  from public.service_orders
  where id_servis like 'SVC-' || month_code || '-%';

  if next_number > 999 then
    raise exception 'Nomor servis bulanan sudah mencapai batas 999';
  end if;

  service_id := 'SVC-' || month_code || '-' || lpad(next_number::text, 3, '0');

  if p_create_claim then
    select id_garansi into warranty_id
    from public.warranty
    where id_unit = p_id_unit
      and status = 'Aktif'
      and business_date between tanggal_mulai and tanggal_berakhir
      and p_tanggal_masuk between tanggal_mulai and tanggal_berakhir
    order by tanggal_mulai desc
    limit 1
    for update;

    if not found then
      raise exception 'Garansi unit tidak aktif';
    end if;

    insert into public.warranty_claim (id_garansi, tanggal, keluhan, tindakan, biaya)
    values (warranty_id, p_tanggal_masuk, btrim(p_keluhan), 'Order servis ' || service_id, 0)
    returning id_klaim into claim_id;
  end if;

  insert into public.service_orders (
    id_servis,
    id_unit,
    id_customer,
    id_klaim,
    jenis_servis,
    brand_model,
    keluhan,
    garansi_servis_hari,
    tanggal_masuk,
    estimasi_selesai,
    qr_payload
  ) values (
    service_id,
    p_id_unit,
    customer_id,
    claim_id,
    p_jenis_servis,
    device_label,
    btrim(p_keluhan),
    p_garansi_servis_hari,
    p_tanggal_masuk,
    p_estimasi_selesai,
    '/s/' || service_id
  )
  returning * into new_order;

  return new_order;
end;
$$;

create function public.update_service_status(
  p_id_servis text,
  p_target_status text,
  p_diagnosa text,
  p_tindakan text,
  p_biaya_jasa numeric,
  p_estimasi_selesai date
)
returns public.service_orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  app_role text := public.current_user_role();
  current_order public.service_orders;
  updated_order public.service_orders;
begin
  if app_role is distinct from 'admin' and app_role is distinct from 'teknisi' then
    raise exception 'Role tidak diizinkan mengubah servis';
  end if;

  select * into current_order
  from public.service_orders
  where id_servis = p_id_servis
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Order servis tidak ditemukan';
  end if;
  if current_order.status = p_target_status then
    return current_order;
  end if;
  if p_target_status = 'Diambil' and app_role is distinct from 'admin' then
    raise exception 'Hanya admin yang dapat menyerahkan unit servis';
  end if;

  update public.service_orders
  set status = p_target_status,
      diagnosa = coalesce(nullif(btrim(p_diagnosa), ''), diagnosa),
      tindakan = coalesce(nullif(btrim(p_tindakan), ''), tindakan),
      biaya_jasa = case
        when p_target_status = 'Selesai' then coalesce(p_biaya_jasa, biaya_jasa)
        else biaya_jasa
      end,
      estimasi_selesai = coalesce(p_estimasi_selesai, estimasi_selesai)
  where id_servis = p_id_servis
  returning * into updated_order;

  if updated_order.id_klaim is not null and updated_order.tindakan is not null then
    update public.warranty_claim
    set tindakan = updated_order.tindakan
    where id_klaim = updated_order.id_klaim;
  end if;

  return updated_order;
end;
$$;

create function public.prepare_service_part_log()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  order_status text;
  part_cost numeric;
  available_stock integer;
  app_role text := public.current_user_role();
begin
  if tg_op = 'INSERT' then
    select status into order_status
    from public.service_orders
    where id_servis = new.id_servis
    for update;
  elsif tg_op = 'DELETE' then
    select status into order_status
    from public.service_orders
    where id_servis = old.id_servis
    for update;
  else
    perform 1
    from public.service_orders
    where id_servis in (old.id_servis, new.id_servis)
    order by id_servis
    for update;

    select status into order_status
    from public.service_orders
    where id_servis = new.id_servis;
  end if;

  if not found then
    raise exception using errcode = 'P0002', message = 'Order servis tidak ditemukan';
  end if;
  if app_role in ('admin', 'teknisi') and order_status <> 'Dikerjakan' then
    raise exception 'Part hanya dapat diubah saat servis berstatus Dikerjakan';
  end if;

  if tg_op = 'DELETE' then
    perform 1 from public.bank_stock where id_part = old.id_part for update;
    return old;
  end if;

  if tg_op = 'UPDATE' and old.id_part is not distinct from new.id_part then
    new.biaya := old.biaya;
    return new;
  end if;

  if tg_op = 'UPDATE' then
    perform 1
    from public.bank_stock
    where id_part in (old.id_part, new.id_part)
    order by id_part
    for update;
  end if;

  select modal_per_unit, stock_qty into part_cost, available_stock
  from public.bank_stock
  where id_part = new.id_part
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Part tidak ditemukan';
  end if;
  if available_stock < 1 then
    raise exception 'Stok part habis';
  end if;

  new.biaya := part_cost;
  return new;
end;
$$;

create function public.adjust_service_part_stock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op in ('UPDATE', 'DELETE')
    and (tg_op = 'DELETE' or old.id_part is distinct from new.id_part) then
    update public.bank_stock
    set stock_qty = stock_qty + 1
    where id_part = old.id_part;
  end if;

  if tg_op in ('INSERT', 'UPDATE')
    and (tg_op = 'INSERT' or old.id_part is distinct from new.id_part) then
    update public.bank_stock
    set stock_qty = stock_qty - 1
    where id_part = new.id_part and stock_qty > 0;

    if not found then
      raise exception 'Stok part habis';
    end if;
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create function public.recalculate_service_part_cost()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    update public.service_orders
    set biaya_part = coalesce((
      select sum(biaya) from public.service_part_log where id_servis = old.id_servis
    ), 0)
    where id_servis = old.id_servis;
  end if;

  if tg_op in ('INSERT', 'UPDATE')
    and (tg_op = 'INSERT' or old.id_servis is distinct from new.id_servis) then
    update public.service_orders
    set biaya_part = coalesce((
      select sum(biaya) from public.service_part_log where id_servis = new.id_servis
    ), 0)
    where id_servis = new.id_servis;
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create trigger prepare_service_part_log
before insert or update or delete on public.service_part_log
for each row execute function public.prepare_service_part_log();

create trigger adjust_service_part_stock
after insert or update or delete on public.service_part_log
for each row execute function public.adjust_service_part_stock();

create trigger recalculate_service_part_cost
after insert or update or delete on public.service_part_log
for each row execute function public.recalculate_service_part_cost();

create function public.add_service_part(
  p_id_servis text,
  p_id_part text,
  p_tanggal date
)
returns public.service_part_log
language plpgsql
security definer
set search_path = ''
as $$
declare
  app_role text := public.current_user_role();
  new_log public.service_part_log;
begin
  if app_role is distinct from 'admin' and app_role is distinct from 'teknisi' then
    raise exception 'Role tidak diizinkan menambah part servis';
  end if;

  insert into public.service_part_log (id_servis, id_part, biaya, tanggal)
  values (p_id_servis, p_id_part, 0, p_tanggal)
  returning * into new_log;

  return new_log;
end;
$$;

create function public.get_public_service(p_public_slug text)
returns table (
  id_servis text,
  jenis_servis text,
  brand_model text,
  status text,
  tanggal_masuk date,
  estimasi_selesai date,
  tanggal_selesai date,
  tanggal_diambil date,
  garansi_servis_hari integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    so.id_servis,
    so.jenis_servis,
    so.brand_model,
    so.status,
    so.tanggal_masuk,
    so.estimasi_selesai,
    so.tanggal_selesai,
    so.tanggal_diambil,
    so.garansi_servis_hari
  from public.service_orders so
  where lower(so.id_servis || '-' || so.public_token::text) = lower(p_public_slug)
$$;

revoke all on function public.validate_service_claim_link() from public;
revoke all on function public.set_service_order_derived_fields() from public;
revoke all on function public.enforce_service_status_transition() from public;
revoke all on function public.create_service_order(text, uuid, text, text, text, text, text, text, text, date, date, integer, boolean) from public;
revoke all on function public.update_service_status(text, text, text, text, numeric, date) from public;
revoke all on function public.prepare_service_part_log() from public;
revoke all on function public.adjust_service_part_stock() from public;
revoke all on function public.recalculate_service_part_cost() from public;
revoke all on function public.add_service_part(text, text, date) from public;
revoke all on function public.get_public_service(text) from public;

grant execute on function public.create_service_order(text, uuid, text, text, text, text, text, text, text, date, date, integer, boolean) to authenticated;
grant execute on function public.update_service_status(text, text, text, text, numeric, date) to authenticated;
grant execute on function public.add_service_part(text, text, date) to authenticated;
grant execute on function public.get_public_service(text) to anon, authenticated;
