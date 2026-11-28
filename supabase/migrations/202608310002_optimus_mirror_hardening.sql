-- Optimus mirror hardening after the initial production rollout.
-- Keeps OC retailer markers internal, makes media readiness own Listed visibility,
-- and canonicalizes the service-role photo RPCs that were hot-fixed during rollout.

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
  total integer := 0;
  effective numeric;
  unit_id text;
  clean_name text;
  clean_brand text;
  clean_model text;
begin
  perform public.assert_reseller_service_role();

  if btrim(coalesce(p_source_code,'')) <> 'optimus-admin' then
    raise exception 'Source Reseller belum didukung';
  end if;
  if p_run_id is null then raise exception 'Run id wajib diisi'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'Items wajib berupa array';
  end if;
  if nullif(btrim(coalesce(p_snapshot_sha256,'')),'') is null then
    raise exception 'Snapshot sha256 wajib diisi';
  end if;

  perform pg_advisory_xact_lock(hashtext('reseller-sync:' || btrim(p_source_code)));
  insert into public.supplier_catalog_sync_runs(id_run,source_code,started_at,status)
  values (p_run_id,btrim(p_source_code),now(),'running')
  on conflict(id_run) do update
    set status='running',started_at=now(),finished_at=null;

  for item in select * from jsonb_array_elements(p_items) loop
    total := total + 1;
    if item ->> 'source_product_id' is null
       or btrim(item ->> 'source_product_id') !~ '^[0-9]+$' then
      raise exception 'Source product ID wajib berupa angka';
    end if;
    clean_name := btrim(regexp_replace(coalesce(item ->> 'name',''), '^OC\d+\s+', '', 'i'));
    clean_brand := btrim(regexp_replace(coalesce(item ->> 'brand',''), '^OC\d+\s+', '', 'i'));
    clean_model := btrim(regexp_replace(coalesce(item ->> 'model',''), '^OC\d+\s+', '', 'i'));
    if nullif(clean_name,'') is null then raise exception 'Nama produk wajib diisi'; end if;
    if nullif(clean_brand,'') is null then raise exception 'Brand produk wajib diisi'; end if;
    if nullif(clean_model,'') is null then raise exception 'Model produk wajib diisi'; end if;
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

    effective := coalesce((item ->> 'sale_price')::numeric,(item ->> 'list_price')::numeric);
    unit_id := 'RS-OPT-' || btrim(item ->> 'source_product_id');
    v_created := not exists(select 1 from public.units u where u.id_unit=unit_id);

    insert into public.units(
      id_unit,jenis_unit,brand,model,judul,spek_awal,spek_saat_ini,
      modal_awal,total_modal,status,tanggal_masuk,harga_listing,
      source_code,source_product_id,source_retailer_id,source_currency,
      source_list_price,source_sale_price,source_availability,
      source_payload_sha256,source_last_seen_at,source_last_sync_run_id
    ) values (
      unit_id,'Reseller',clean_brand,clean_model,clean_name,
      nullif(btrim(coalesce(item ->> 'description','')),''),
      nullif(btrim(coalesce(item ->> 'description','')),''),
      null,null,'Delisted',current_date,effective,
      btrim(p_source_code),btrim(item ->> 'source_product_id'),
      nullif(btrim(coalesce(item ->> 'retailer_id','')),''),'IDR',
      (item ->> 'list_price')::numeric,(item ->> 'sale_price')::numeric,
      item ->> 'availability',btrim(p_snapshot_sha256),now(),p_run_id
    )
    on conflict(id_unit) do update
      set brand=excluded.brand,
          model=excluded.model,
          judul=excluded.judul,
          spek_awal=excluded.spek_awal,
          spek_saat_ini=excluded.spek_saat_ini,
          harga_listing=excluded.harga_listing,
          source_retailer_id=excluded.source_retailer_id,
          source_list_price=excluded.source_list_price,
          source_sale_price=excluded.source_sale_price,
          source_availability=excluded.source_availability,
          source_payload_sha256=excluded.source_payload_sha256,
          source_last_seen_at=now(),
          source_last_sync_run_id=excluded.source_last_sync_run_id;

    -- New/in-stock rows remain hidden until the media step proves four selected
    -- photos and explicitly calls set_reseller_visibility(...,'Listed'). Existing
    -- healthy Listed rows stay visible during an in-place refresh. OOS is hidden
    -- immediately and does not wait for media/finalize.
    if item ->> 'availability' <> 'in stock' then
      perform public.set_reseller_visibility(btrim(item ->> 'source_product_id'),'Delisted');
    end if;

    if v_created then
      v_created_count := v_created_count + 1;
    else
      v_updated_count := v_updated_count + 1;
    end if;
  end loop;

  update public.supplier_catalog_sync_runs
     set finished_at=now(),status='succeeded',pagination_complete=true,
         item_count=total,created_count=v_created_count,
         updated_count=v_updated_count,snapshot_sha256=btrim(p_snapshot_sha256)
   where id_run=p_run_id;

  return jsonb_build_object(
    'run_id',p_run_id,'created',v_created_count,'updated',v_updated_count,
    'skipped',0,'total',total
  );
end;
$$;

-- Canonical service-role assertion and photo commit definitions. These make the
-- production hot-fixes reproducible on a fresh database without relaxing Stok.
create or replace function public.require_photo_manager()
returns void
language plpgsql
security definer
set search_path=''
as $$
declare
  claims jsonb;
  claim_role text;
begin
  if public.current_user_role() in ('admin','owner') then return; end if;
  claims := coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb;
  claim_role := coalesce(claims ->> 'role',claims -> 'app_metadata' ->> 'role');
  if claim_role='service_role' then return; end if;
  raise exception 'Hanya admin dan owner yang dapat mengelola foto unit';
end;
$$;

create or replace function public.set_reseller_visibility(
  p_source_product_id text,
  p_status text
)
returns public.units
language plpgsql
security definer
set search_path=''
as $$
declare
  result public.units;
begin
  perform public.assert_reseller_service_role();
  if p_status not in ('Listed','Delisted') then
    raise exception 'Status Reseller hanya Listed atau Delisted';
  end if;
  perform set_config('app.reseller_sync_flow','on',true);
  update public.units
     set status=p_status,updated_at=now()
   where source_product_id=btrim(p_source_product_id)
     and source_code='optimus-admin'
     and jenis_unit='Reseller'
  returning * into result;
  if not found then
    raise exception using errcode='P0002',message='Unit Reseller tidak ditemukan';
  end if;
  return result;
end;
$$;

create or replace function public.assert_unit_photo_object(
  p_id_unit text,p_id_set uuid,p_position smallint,p_storage_path text,p_content_type text
)
returns void
language plpgsql
immutable
set search_path=''
as $$
declare
  v_prefix text := p_id_unit||'/'||p_id_set::text||'/'||p_position::text||'-';
  v_tail text;
  v_ext text;
begin
  if p_storage_path is null or p_storage_path<>btrim(p_storage_path)
     or left(p_storage_path,length(v_prefix))<>v_prefix then
    raise exception 'Canonical photo path is invalid';
  end if;
  v_tail := substr(p_storage_path,length(v_prefix)+1);
  if p_id_unit like 'RS-OPT-%' then
    if v_tail !~ '^[0-9a-f]{64}[.](jpg|jpeg|png|webp)$' then
      raise exception 'Canonical photo path is invalid';
    end if;
  elsif v_tail !~ '^[0-9a-f]{32}[.](jpg|jpeg|png|webp)$' then
    raise exception 'Canonical photo path is invalid';
  end if;
  v_ext := split_part(v_tail,'.',2);
  if not ((p_content_type='image/jpeg' and v_ext in ('jpg','jpeg'))
       or (p_content_type='image/png' and v_ext='png')
       or (p_content_type='image/webp' and v_ext='webp')) then
    raise exception 'Photo MIME type and extension do not agree';
  end if;
end;
$$;

create or replace function public.commit_reseller_photo(
  p_id_unit text,p_id_set uuid,p_position smallint,p_storage_path text,p_public_url text,
  p_content_type text,p_byte_size bigint,p_checksum text
)
returns public.unit_photos
language plpgsql
security definer
set search_path=''
as $$
declare
  result public.unit_photos;
begin
  perform public.require_photo_manager();
  perform public.assert_unit_photo_object(
    p_id_unit,p_id_set,p_position,btrim(p_storage_path),p_content_type
  );
  perform 1
    from public.units u
    join public.unit_photo_sets s on s.id_unit=u.id_unit
    where u.id_unit=p_id_unit and u.jenis_unit='Reseller'
      and s.id_set=p_id_set and not s.deletion_pending
    for update of u,s;
  if not found then raise exception 'Unit tidak ditemukan'; end if;
  perform public.unit_photo_public_url(btrim(p_storage_path),nullif(btrim(p_public_url),''));

  select * into result from public.unit_photos
    where id_set=p_id_set and position=p_position for update;
  if found then
    update public.unit_photos
       set storage_path=btrim(p_storage_path),public_url=btrim(p_public_url),
           content_type=p_content_type,byte_size=p_byte_size,
           checksum=p_checksum,updated_at=now()
     where id_set=p_id_set and position=p_position
     returning * into result;
    return result;
  end if;
  insert into public.unit_photos(
    id_set,position,storage_path,public_url,content_type,byte_size,checksum
  ) values (
    p_id_set,p_position,btrim(p_storage_path),btrim(p_public_url),
    p_content_type,p_byte_size,p_checksum
  ) returning * into result;
  return result;
end;
$$;

-- OCxxxx stays in units.source_retailer_id for service/admin reconciliation only.
-- Public catalog RPCs intentionally omit both it and source timing metadata.
drop function if exists public.get_catalog_units();
drop function if exists public.get_catalog_unit(text);

create function public.get_catalog_units()
returns table(
  id_unit text,brand text,model text,judul text,spek_saat_ini text,
  kondisi_fungsi text,harga_listing numeric,foto_url text[],
  updated_at timestamptz,jenis_unit text
)
language sql
security definer
stable
set search_path=''
as $$
  select u.id_unit,u.brand,u.model,u.judul,u.spek_saat_ini,u.kondisi_fungsi,
         u.harga_listing,photos.foto_url,u.updated_at,u.jenis_unit
  from public.units u
  left join lateral(
    select array_agg(p.public_url order by p.position) foto_url
    from public.unit_photo_sets s
    join public.unit_photos p on p.id_set=s.id_set
    where s.id_unit=u.id_unit and s.is_selected and not s.deletion_pending
  ) photos on true
  where u.status='Listed' and u.harga_listing is not null
  order by u.updated_at desc,u.id_unit;
$$;

create function public.get_catalog_unit(p_id_unit text)
returns table(
  id_unit text,brand text,model text,judul text,spek_saat_ini text,
  kondisi_fungsi text,harga_listing numeric,foto_url text[],status text,
  tanggal_masuk date,jenis_unit text
)
language sql
security definer
stable
set search_path=''
as $$
  select u.id_unit,u.brand,u.model,u.judul,u.spek_saat_ini,u.kondisi_fungsi,
         u.harga_listing,photos.foto_url,u.status,u.tanggal_masuk,u.jenis_unit
  from public.units u
  left join lateral(
    select array_agg(p.public_url order by p.position) foto_url
    from public.unit_photo_sets s
    join public.unit_photos p on p.id_set=s.id_set
    where s.id_unit=u.id_unit and s.is_selected and not s.deletion_pending
  ) photos on true
  where u.id_unit=p_id_unit and u.status='Listed' and u.harga_listing is not null;
$$;

revoke all on function public.get_catalog_units() from public;
revoke all on function public.get_catalog_unit(text) from public;
grant execute on function public.get_catalog_units() to anon,authenticated;
grant execute on function public.get_catalog_unit(text) to anon,authenticated;
revoke all on function public.set_reseller_visibility(text,text) from public,anon;
grant execute on function public.set_reseller_visibility(text,text) to authenticated;
revoke all on function public.commit_reseller_photo(text,uuid,smallint,text,text,text,bigint,text) from public,anon;
grant execute on function public.commit_reseller_photo(text,uuid,smallint,text,text,text,bigint,text) to authenticated;

select pg_notify('pgrst','reload schema');
