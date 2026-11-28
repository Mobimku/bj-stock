-- Reseller unit kind + Optimus catalog mirror foundation.
-- Reseller rows share the catalog/channel surface but never enter BJ Finance/Sales.

alter table public.units
  alter column modal_awal drop not null,
  alter column total_modal drop not null;

alter table public.units
  add column if not exists jenis_unit text not null default 'Stok',
  add column if not exists source_code text,
  add column if not exists source_product_id text,
  add column if not exists source_retailer_id text,
  add column if not exists source_currency text,
  add column if not exists source_list_price numeric(14,2),
  add column if not exists source_sale_price numeric(14,2),
  add column if not exists source_availability text,
  add column if not exists source_payload_sha256 text,
  add column if not exists source_last_seen_at timestamptz,
  add column if not exists source_last_sync_run_id uuid;

alter table public.units drop constraint if exists units_modal_awal_check;
alter table public.units drop constraint if exists units_total_modal_check;
alter table public.units drop constraint if exists units_jenis_unit_check;
alter table public.units drop constraint if exists units_kind_finance_check;
alter table public.units drop constraint if exists units_reseller_source_check;
alter table public.units drop constraint if exists units_reseller_status_check;

alter table public.units
  add constraint units_jenis_unit_check check (jenis_unit in ('Stok','Reseller')),
  add constraint units_kind_finance_check check (
    (jenis_unit='Stok' and modal_awal is not null and modal_awal > 0
      and total_modal is not null and total_modal > 0)
    or
    (jenis_unit='Reseller' and modal_awal is null and total_modal is null)
  ),
  add constraint units_reseller_source_check check (
    jenis_unit <> 'Reseller'
    or (
      source_code is not null and source_code = btrim(source_code) and source_code <> ''
      and source_product_id is not null and source_product_id ~ '^[0-9]+$'
      and source_currency = 'IDR'
      and source_list_price is not null and source_list_price > 0
      and (source_sale_price is null or source_sale_price > 0)
      and source_availability in ('in stock','out of stock')
      and harga_listing is not null and harga_listing > 0
      and serial_number is null and sumber_beli is null and qr_payload is null
    )
  ),
  add constraint units_reseller_status_check check (
    jenis_unit <> 'Reseller' or status in ('Listed','Delisted')
  );

create unique index if not exists units_source_product_uidx
  on public.units(source_code,source_product_id)
  where jenis_unit='Reseller';
create index if not exists units_reseller_active_idx
  on public.units(source_code,status,source_last_seen_at desc)
  where jenis_unit='Reseller';

create table if not exists public.supplier_catalog_sync_runs (
  id_run uuid primary key,
  source_code text not null check (source_code=btrim(source_code) and source_code<>''),
  started_at timestamptz not null,
  finished_at timestamptz,
  status text not null check (status in ('running','succeeded','failed','incomplete','auth_required')),
  pagination_complete boolean not null default false,
  item_count integer check (item_count is null or item_count >= 0),
  snapshot_sha256 text,
  error_code text,
  error_summary text,
  created_count integer not null default 0 check (created_count >= 0),
  updated_count integer not null default 0 check (updated_count >= 0),
  delisted_count integer not null default 0 check (delisted_count >= 0),
  created_at timestamptz not null default now()
);

alter table public.supplier_catalog_sync_runs enable row level security;
revoke all on public.supplier_catalog_sync_runs from public,anon,authenticated;
create policy "admins read supplier catalog sync runs"
  on public.supplier_catalog_sync_runs for select to authenticated
  using (public.current_user_role() in ('admin','owner'));
grant select on public.supplier_catalog_sync_runs to authenticated;

alter table public.units drop constraint if exists units_source_last_sync_run_fkey;
alter table public.units add constraint units_source_last_sync_run_fkey
  foreign key (source_last_sync_run_id) references public.supplier_catalog_sync_runs(id_run);

create or replace function public.set_unit_derived_fields()
returns trigger
language plpgsql
set search_path=''
as $$
begin
  if new.jenis_unit='Reseller' then
    new.modal_awal := null;
    new.total_modal := null;
    new.qr_payload := null;
  else
    select new.modal_awal + coalesce(sum(
      case when jenis='downgrade' then -biaya else biaya end
    ),0)
    into new.total_modal
    from public.upgrade_log
    where id_unit=new.id_unit;
    new.qr_payload := new.id_unit;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists set_unit_derived_fields on public.units;
create trigger set_unit_derived_fields
before insert or update of jenis_unit,modal_awal,total_modal,qr_payload on public.units
for each row execute function public.set_unit_derived_fields();

create or replace function public.journal_unit_purchase()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
declare kas_id uuid;
begin
  if new.jenis_unit='Stok' and new.modal_awal > 0 then
    select id_account into kas_id from public.finance_accounts where nama='Kas Toko' limit 1;
    perform public.record_finance_txn(
      'Keluar','Pembelian Unit',kas_id,new.modal_awal,
      'Stock','Unit',new.id_unit,'unit-purchase:'||new.id_unit
    );
  end if;
  return new;
end;
$$;

create or replace function public.enforce_unit_status_transition()
returns trigger
language plpgsql
set search_path=''
as $$
begin
  if new.jenis_unit is distinct from old.jenis_unit then
    raise exception 'Jenis unit tidak dapat diubah';
  end if;
  if new.status=old.status then
    new.updated_at:=now();
    return new;
  end if;
  if old.jenis_unit='Reseller' then
    if old.status in ('Listed','Delisted') and new.status in ('Listed','Delisted')
       and current_setting('app.reseller_sync_flow',true)='on' then
      new.updated_at:=now();
      return new;
    end if;
    raise exception 'Reseller hanya dapat diubah oleh sinkronisasi katalog';
  end if;
  if (old.status='Masuk' and new.status='QC')
    or (old.status='QC' and new.status='Ready')
    or (old.status='Ready' and new.status='Listed')
    or (old.status='Terjual' and new.status='Ready' and current_setting('app.returns_flow',true)='on')
    or (old.status in ('Ready','Listed') and new.status='Terjual' and current_setting('app.sales_flow',true)='on')
    or (old.status in ('Ready','Listed') and new.status='Delisted' and current_setting('app.delist_flow',true)='on')
    or (old.status='Delisted' and new.status='Ready' and current_setting('app.reactivate_flow',true)='on')
    or (old.status='Terjual' and new.status='QC' and current_setting('app.warranty_replacement_flow',true)='on')
    or (old.status in ('Ready','Listed') and new.status='Terjual' and current_setting('app.warranty_replacement_flow',true)='on')
    or (old.status in ('Ready','Listed') and new.status='Dipesan' and current_setting('app.reservation_flow',true)='on')
    or (old.status='Dipesan' and new.status in ('Ready','Listed','Terjual') and current_setting('app.reservation_flow',true)='on') then
    new.updated_at:=now();
    return new;
  end if;
  raise exception 'Transisi status unit dari % ke % tidak diizinkan',old.status,new.status;
end;
$$;

create or replace function public.create_reseller_unit(
  p_source_code text,
  p_source_product_id text,
  p_source_retailer_id text,
  p_brand text,
  p_model text,
  p_judul text,
  p_spek_saat_ini text,
  p_source_list_price numeric,
  p_source_sale_price numeric default null
)
returns public.units
language plpgsql
security definer
set search_path=''
as $$
declare
  result public.units;
  effective_price numeric;
  unit_id text;
begin
  if coalesce(public.current_user_role(),auth.jwt()->>'role','') not in ('admin','owner','service_role') then
    raise exception 'Hanya admin, owner, atau service role yang dapat menambah unit Reseller';
  end if;
  if btrim(coalesce(p_source_code,''))<>'optimus-admin' then raise exception 'Source Reseller belum didukung'; end if;
  if btrim(coalesce(p_source_product_id,'')) !~ '^[0-9]+$' then raise exception 'Source product ID tidak valid'; end if;
  if nullif(btrim(coalesce(p_brand,'')),'') is null then raise exception 'Brand wajib diisi'; end if;
  if nullif(btrim(coalesce(p_judul,'')),'') is null then raise exception 'Judul wajib diisi'; end if;
  if p_source_list_price is null or p_source_list_price<=0 then raise exception 'Harga sumber wajib lebih dari 0'; end if;
  if p_source_sale_price is not null and p_source_sale_price<=0 then raise exception 'Harga promo harus lebih dari 0'; end if;
  effective_price:=coalesce(p_source_sale_price,p_source_list_price);
  unit_id:='RS-OPT-'||btrim(p_source_product_id);
  insert into public.units(
    id_unit,jenis_unit,brand,model,judul,spek_awal,spek_saat_ini,
    modal_awal,total_modal,status,tanggal_masuk,harga_listing,
    source_code,source_product_id,source_retailer_id,source_currency,
    source_list_price,source_sale_price,source_availability,source_last_seen_at
  ) values (
    unit_id,'Reseller',btrim(p_brand),nullif(btrim(coalesce(p_model,'')),''),btrim(p_judul),
    nullif(btrim(coalesce(p_spek_saat_ini,'')),''),nullif(btrim(coalesce(p_spek_saat_ini,'')),''),
    null,null,'Delisted',current_date,effective_price,
    'optimus-admin',btrim(p_source_product_id),nullif(btrim(coalesce(p_source_retailer_id,'')),''),'IDR',
    p_source_list_price,p_source_sale_price,'in stock',now()
  ) returning * into result;
  return result;
end;
$$;

revoke all on function public.create_reseller_unit(text,text,text,text,text,text,text,numeric,numeric) from public,anon;
grant execute on function public.create_reseller_unit(text,text,text,text,text,text,text,numeric,numeric) to authenticated;

-- Central database backstop: Reseller is catalog/channel only, never transaction/Finance.
create or replace function public.block_reseller_operational_flow()
returns trigger language plpgsql set search_path='' as $$
declare unit_id text; kind text;
begin
  if tg_table_name='warranty_replacements' then unit_id:=new.replacement_unit_id;
  else unit_id:=new.id_unit;
  end if;
  select jenis_unit into kind from public.units where id_unit=unit_id;
  if kind='Reseller' then raise exception 'Unit Reseller hanya untuk katalog/lead dan tidak dapat masuk alur %',tg_table_name; end if;
  return new;
end $$;

do $$ begin
  if to_regclass('public.sales') is not null then
    drop trigger if exists block_reseller_sales on public.sales;
    create trigger block_reseller_sales before insert or update of id_unit on public.sales for each row execute function public.block_reseller_operational_flow();
  end if;
  if to_regclass('public.reservations') is not null then
    drop trigger if exists block_reseller_reservations on public.reservations;
    create trigger block_reseller_reservations before insert or update of id_unit on public.reservations for each row execute function public.block_reseller_operational_flow();
  end if;
  if to_regclass('public.upgrade_log') is not null then
    drop trigger if exists block_reseller_upgrades on public.upgrade_log;
    create trigger block_reseller_upgrades before insert or update of id_unit on public.upgrade_log for each row execute function public.block_reseller_operational_flow();
  end if;
  if to_regclass('public.sale_unit_tests') is not null then
    drop trigger if exists block_reseller_sale_tests on public.sale_unit_tests;
    create trigger block_reseller_sale_tests before insert or update of id_unit on public.sale_unit_tests for each row execute function public.block_reseller_operational_flow();
  end if;
  if to_regclass('public.service_orders') is not null then
    drop trigger if exists block_reseller_service_orders on public.service_orders;
    create trigger block_reseller_service_orders before insert or update of id_unit on public.service_orders for each row when (new.id_unit is not null) execute function public.block_reseller_operational_flow();
  end if;
  if to_regclass('public.warranty_replacements') is not null then
    drop trigger if exists block_reseller_replacements on public.warranty_replacements;
    create trigger block_reseller_replacements before insert or update of replacement_unit_id on public.warranty_replacements for each row execute function public.block_reseller_operational_flow();
  end if;
end $$;

-- Public catalog stays one Listed pipeline; expose kind/source label for honest UI.
drop function if exists public.get_catalog_units();
drop function if exists public.get_catalog_unit(text);
create function public.get_catalog_units()
returns table(
  id_unit text,brand text,model text,judul text,spek_saat_ini text,kondisi_fungsi text,
  harga_listing numeric,foto_url text[],updated_at timestamptz,jenis_unit text,source_retailer_id text
)
language sql security definer stable set search_path='' as $$
  select u.id_unit,u.brand,u.model,u.judul,u.spek_saat_ini,u.kondisi_fungsi,u.harga_listing,
    photos.foto_url,u.updated_at,u.jenis_unit,u.source_retailer_id
  from public.units u
  left join lateral(
    select array_agg(p.public_url order by p.position) foto_url
    from public.unit_photo_sets s join public.unit_photos p on p.id_set=s.id_set
    where s.id_unit=u.id_unit and s.is_selected
    group by s.id_set having count(*)=4 and count(distinct p.position)=4 and min(p.position)=1 and max(p.position)=4
  ) photos on true
  where u.status='Listed' and u.harga_listing is not null
  order by u.updated_at desc,u.id_unit
$$;
create function public.get_catalog_unit(p_id_unit text)
returns table(
  id_unit text,brand text,model text,judul text,spek_saat_ini text,kondisi_fungsi text,
  harga_listing numeric,foto_url text[],status text,tanggal_masuk date,jenis_unit text,source_retailer_id text,source_last_seen_at timestamptz
)
language sql security definer stable set search_path='' as $$
  select u.id_unit,u.brand,u.model,u.judul,u.spek_saat_ini,u.kondisi_fungsi,u.harga_listing,
    photos.foto_url,u.status,u.tanggal_masuk,u.jenis_unit,u.source_retailer_id,u.source_last_seen_at
  from public.units u
  left join lateral(
    select array_agg(p.public_url order by p.position) foto_url
    from public.unit_photo_sets s join public.unit_photos p on p.id_set=s.id_set
    where s.id_unit=u.id_unit and s.is_selected
    group by s.id_set having count(*)=4 and count(distinct p.position)=4 and min(p.position)=1 and max(p.position)=4
  ) photos on true
  where u.id_unit=p_id_unit and u.status='Listed' and u.harga_listing is not null
$$;
revoke all on function public.get_catalog_units(),public.get_catalog_unit(text) from public;
grant execute on function public.get_catalog_units(),public.get_catalog_unit(text) to anon,authenticated;

-- ============================================================
-- Reseller catalog snapshot ingest (appended block).
-- Service-role only; fail-closed; missing ids never delist unless
-- finalize_reseller_catalog_run is called with p_complete=true.
-- ============================================================

create or replace function public.assert_reseller_service_role()
returns void
language plpgsql
set search_path = ''
as $$
declare
  claims jsonb;
  claim_role text;
begin
  claims := coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
  claim_role := coalesce(claims ->> 'role', claims -> 'app_metadata' ->> 'role');
  if claim_role is distinct from 'service_role' then
    raise exception 'Hanya service role yang dapat menjalankan sinkronisasi katalog Reseller';
  end if;
end;
$$;

create or replace function public.set_reseller_visibility(
  p_source_product_id text,
  p_status text
)
returns public.units
language plpgsql
security definer
set search_path = ''
as $$
declare
  result public.units;
begin
  if p_status not in ('Listed','Delisted') then
    raise exception 'Status Reseller hanya Listed atau Delisted';
  end if;
  perform set_config('app.reseller_sync_flow','on',true);
  update public.units
     set status = p_status,
         updated_at = now()
   where source_product_id = btrim(p_source_product_id)
     and jenis_unit = 'Reseller'
  returning * into result;
  if not found then
    raise exception using errcode = 'P0002', message = 'Unit Reseller tidak ditemukan';
  end if;
  return result;
end;
$$;

create or replace function public.ingest_reseller_catalog_snapshot(
  p_run_id uuid,
  p_source_code text,
  p_items jsonb,
  p_snapshot_sha256 text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  v_created boolean;
  v_created_count integer := 0;
  v_updated_count integer := 0;
  skipped_count integer := 0;
  total integer := 0;
  effective numeric;
  unit_id text;
begin
  perform public.assert_reseller_service_role();

  if btrim(coalesce(p_source_code,'')) <> 'optimus-admin' then
    raise exception 'Source Reseller belum didukung';
  end if;
  if p_run_id is null then
    raise exception 'Run id wajib diisi';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'Items wajib berupa array';
  end if;
  if p_snapshot_sha256 is null or btrim(p_snapshot_sha256) = '' then
    raise exception 'Snapshot sha256 wajib diisi';
  end if;

  perform pg_advisory_xact_lock(hashtext('reseller-sync:' || btrim(p_source_code)));

  insert into public.supplier_catalog_sync_runs(id_run,source_code,started_at,status)
  values (p_run_id, btrim(p_source_code), now(), 'running')
  on conflict (id_run) do update
    set status = 'running', started_at = now(), finished_at = null;

  for item in select * from jsonb_array_elements(p_items) loop
    total := total + 1;

    if item ->> 'source_product_id' is null
       or btrim(item ->> 'source_product_id') !~ '^[0-9]+$' then
      raise exception 'Source product ID wajib berupa angka';
    end if;
    if nullif(btrim(coalesce(item ->> 'name','')),'') is null then
      raise exception 'Nama produk wajib diisi';
    end if;
    if item ->> 'list_price' is null or (item ->> 'list_price')::numeric <= 0 then
      raise exception 'Harga sumber wajib lebih dari 0';
    end if;
    if item ->> 'sale_price' is not null and (item ->> 'sale_price')::numeric <= 0 then
      raise exception 'Harga promo wajib lebih dari 0';
    end if;
    if coalesce(item ->> 'availability','') not in ('in stock','out of stock') then
      raise exception 'Availability tidak valid';
    end if;
    if coalesce(item ->> 'currency','IDR') <> 'IDR' then
      raise exception 'Hanya IDR yang didukung';
    end if;

    effective := coalesce((item ->> 'sale_price')::numeric, (item ->> 'list_price')::numeric);
    unit_id := 'RS-OPT-' || btrim(item ->> 'source_product_id');
    v_created := not exists (select 1 from public.units u where u.id_unit = unit_id);

    insert into public.units (
      id_unit, jenis_unit, brand, model, judul, spek_awal, spek_saat_ini,
      modal_awal, total_modal, status, tanggal_masuk, harga_listing,
      source_code, source_product_id, source_retailer_id, source_currency,
      source_list_price, source_sale_price, source_availability,
      source_payload_sha256, source_last_seen_at, source_last_sync_run_id
    ) values (
      unit_id, 'Reseller',
      btrim(regexp_replace(coalesce(item ->> 'brand',''), '^OC\\d+\\s+', '', 'i')),
      null,
      btrim(regexp_replace(item ->> 'name', '^OC\\d+\\s+', '', 'i')),
      nullif(btrim(coalesce(item ->> 'description','')),''),
      nullif(btrim(coalesce(item ->> 'description','')),''),
      null, null,
      'Delisted',
      current_date,
      effective,
      btrim(p_source_code),
      btrim(item ->> 'source_product_id'),
      nullif(btrim(coalesce(item ->> 'retailer_id','')),''),
      'IDR',
      (item ->> 'list_price')::numeric,
      (item ->> 'sale_price')::numeric,
      item ->> 'availability',
      btrim(p_snapshot_sha256),
      now(),
      p_run_id
    )
    on conflict (id_unit) do update
      set judul = excluded.judul,
          spek_awal = excluded.spek_awal,
          spek_saat_ini = excluded.spek_saat_ini,
          harga_listing = excluded.harga_listing,
          source_retailer_id = excluded.source_retailer_id,
          source_list_price = excluded.source_list_price,
          source_sale_price = excluded.source_sale_price,
          source_availability = excluded.source_availability,
          source_payload_sha256 = excluded.source_payload_sha256,
          source_last_seen_at = now(),
          source_last_sync_run_id = excluded.source_last_sync_run_id;

    perform public.set_reseller_visibility(
      btrim(item ->> 'source_product_id'),
      case when item ->> 'availability' = 'in stock' then 'Listed' else 'Delisted' end
    );

    if v_created then
      v_created_count := v_created_count + 1;
    else
      v_updated_count := v_updated_count + 1;
    end if;

  end loop;

  update public.supplier_catalog_sync_runs
     set finished_at = now(),
         status = 'succeeded',
         pagination_complete = true,
         item_count = total,
         created_count = v_created_count,
         updated_count = v_updated_count,
         snapshot_sha256 = btrim(p_snapshot_sha256)
   where id_run = p_run_id;

  skipped_count := 0;
  return jsonb_build_object(
    'run_id', p_run_id,
    'created', v_created_count,
    'updated', v_updated_count,
    'skipped', skipped_count,
    'total', total
  );
end;
$$;

create or replace function public.finalize_reseller_catalog_run(
  p_run_id uuid,
  p_missing_ids text[],
  p_snapshot_sha256 text,
  p_complete boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_delisted_count integer := 0;
  missing_id text;
begin
  perform public.assert_reseller_service_role();
  perform pg_advisory_xact_lock(hashtext('reseller-sync:optimus-admin'));

  if p_missing_ids is not null and array_length(p_missing_ids, 1) > 0 then
    if p_complete is not true then
      -- complete=false: never delist; missing ids are ignored silently.
      null;
    else
      foreach missing_id in array p_missing_ids loop
        if missing_id is null or btrim(missing_id) !~ '^[0-9]+$' then
          raise exception 'Source product ID wajib berupa angka';
        end if;
        if exists (
          select 1 from public.units
          where source_product_id = btrim(missing_id)
            and jenis_unit = 'Reseller'
            and status = 'Listed'
        ) then
          perform public.set_reseller_visibility(btrim(missing_id), 'Delisted');
          v_delisted_count := v_delisted_count + 1;
        end if;
      end loop;
    end if;
  end if;

  update public.supplier_catalog_sync_runs
     set finished_at = now(),
         status = 'succeeded',
         snapshot_sha256 = coalesce(btrim(p_snapshot_sha256), snapshot_sha256),
         delisted_count = v_delisted_count
   where id_run = p_run_id
     and status = 'running';

  return jsonb_build_object('run_id', p_run_id, 'delisted', v_delisted_count);
end;
$$;

revoke all on function public.assert_reseller_service_role() from public,anon,authenticated;
revoke all on function public.set_reseller_visibility(text,text) from public,anon;
revoke all on function public.ingest_reseller_catalog_snapshot(uuid,text,jsonb,text) from public,anon;
revoke all on function public.finalize_reseller_catalog_run(uuid,text[],text,boolean) from public,anon;
grant execute on function public.set_reseller_visibility(text,text) to authenticated;
grant execute on function public.ingest_reseller_catalog_snapshot(uuid,text,jsonb,text) to authenticated;
grant execute on function public.finalize_reseller_catalog_run(uuid,text[],text,boolean) to authenticated;



-- Reseller public visibility is sync-owned: mirrored photos are attached by the
-- media step, not required synchronously at ingest time. Stok keeps the strict gate.
create or replace function public.require_listed_unit_photo_set()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
begin
  if new.status = 'Listed' and old.status is distinct from 'Listed' then
    if new.jenis_unit = 'Reseller' then
      return new;
    end if;
    if new.harga_listing is null or new.harga_listing <= 0 then raise exception 'harga_listing wajib diisi sebelum Listed'; end if;
    select count(*) into v_count from public.unit_photo_sets s
      where s.id_unit=new.id_unit and s.is_selected
        and (select count(*) from public.unit_photos p where p.id_set=s.id_set)=4;
    if v_count<>1 then raise exception 'Unit requires one complete selected photo set before Listed'; end if;
  end if;
  return new;
end $$;


-- Reseller units use deterministic sha256 object names (64 hex); Stok keeps the
-- 32-hex nonce contract untouched. Path prefix binding is still exact.
create or replace function public.assert_unit_photo_object(
  p_id_unit text, p_id_set uuid, p_position smallint, p_storage_path text, p_content_type text)
returns void language plpgsql immutable set search_path='' as $$
declare v_prefix text := p_id_unit||'/'||p_id_set::text||'/'||p_position::text||'-'; v_tail text; v_ext text;
begin
  if p_storage_path is null or p_storage_path <> btrim(p_storage_path)
     or left(p_storage_path, length(v_prefix)) <> v_prefix then
    raise exception 'Canonical photo path is invalid';
  end if;
  v_tail := substr(p_storage_path, length(v_prefix)+1);
  if p_id_unit like 'RS-OPT-%' then
    if v_tail !~ '^[0-9a-f]{64}[.](jpg|jpeg|png|webp)$' then raise exception 'Canonical photo path is invalid'; end if;
  else
    if v_tail !~ '^[0-9a-f]{32}[.](jpg|jpeg|png|webp)$' then raise exception 'Canonical photo path is invalid'; end if;
  end if;
  v_ext := split_part(v_tail,'.',2);
  if not ((p_content_type='image/jpeg' and v_ext in ('jpg','jpeg'))
       or (p_content_type='image/png' and v_ext='png')
       or (p_content_type='image/webp' and v_ext='webp')) then
    raise exception 'Photo MIME type and extension do not agree';
  end if;
end $$;


-- Reseller mirror commits photos server-side with validated bytes + checksums,
-- bypassing the browser-issued upload authorization table (Stok-only flow).
create or replace function public.commit_reseller_photo(
  p_id_unit text, p_id_set uuid, p_position smallint, p_storage_path text, p_public_url text,
  p_content_type text, p_byte_size bigint, p_checksum text
)
returns public.unit_photos
language plpgsql
security definer
set search_path=''
as $$
declare
  result public.unit_photos;
  v_public_url text;
begin
  perform public.require_photo_manager();
  perform public.assert_unit_photo_object(p_id_unit,p_id_set,p_position,btrim(p_storage_path),p_content_type);
  perform 1 from public.units where id_unit=p_id_unit and jenis_unit='Reseller' for update;
  if not found then raise exception 'Unit tidak ditemukan'; end if;
  -- Reseller refreshes the same set in place; the set may be currently selected.
  -- Stok keeps the guard via commit_unit_photo.
  perform public.unit_photo_public_url(btrim(p_storage_path), nullif(btrim(p_public_url),''));
  select * into result from public.unit_photos where id_set=p_id_set and position=p_position for update;
  if found then
    update public.unit_photos set storage_path=btrim(p_storage_path),public_url=btrim(p_public_url),content_type=p_content_type,
      byte_size=p_byte_size,checksum=p_checksum,updated_at=now() where id_set=p_id_set and position=p_position returning * into result;
    return result;
  end if;
  insert into public.unit_photos(id_set,position,storage_path,public_url,content_type,byte_size,checksum)
  values(p_id_set,p_position,btrim(p_storage_path),btrim(p_public_url),p_content_type,p_byte_size,p_checksum) returning * into result;
  return result;
end $$;

revoke all on function public.commit_reseller_photo(text,uuid,smallint,text,text,text,bigint,text) from public,anon;
grant execute on function public.commit_reseller_photo(text,uuid,smallint,text,text,text,bigint,text) to authenticated;

-- Media RPCs check require_photo_manager(); the sync worker authenticates as
-- service_role, so allow it explicitly alongside admin/owner.
create or replace function public.require_photo_manager()
returns void language plpgsql security definer set search_path='' as $$
begin
  if public.current_user_role() in ('admin','owner') then return; end if;
  declare claims jsonb; claim_role text;
  begin
    claims := coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
    claim_role := coalesce(claims ->> 'role', claims -> 'app_metadata' ->> 'role');
    if claim_role = 'service_role' then return; end if;
  end;
  raise exception 'Hanya admin dan owner yang dapat mengelola foto unit';
end $$;

select pg_notify('pgrst','reload schema');
