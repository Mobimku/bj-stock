-- F2 security/integrity hardening for normalized photo sets.
alter table public.unit_photo_sets
  add column if not exists deletion_pending boolean not null default false;

-- Canonical object binding: <id_unit>/<id_set>/<position>-<32 hex nonce>.<ext> with MIME/extension agreement.
-- The nonce charset/length mirrors randomBytes(16).toString("hex") issued by app/api/units/[id]/photos/route.ts.
-- The prefix is compared literally (never interpolated into the regex) so that an id_unit containing
-- regex metacharacters cannot widen the pattern.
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
  if v_tail !~ '^[0-9a-f]{32}[.](jpg|jpeg|png|webp)$' then raise exception 'Canonical photo path is invalid'; end if;
  v_ext := split_part(v_tail,'.',2);
  if not ((p_content_type='image/jpeg' and v_ext in ('jpg','jpeg'))
       or (p_content_type='image/png' and v_ext='png')
       or (p_content_type='image/webp' and v_ext='webp')) then
    raise exception 'Photo MIME type and extension do not agree';
  end if;
end $$;

-- public_url is always rebuilt server-side from the canonical storage path; a caller-supplied URL is
-- only tolerated when byte-identical to the derived one.
create or replace function public.unit_photo_public_url(p_storage_path text, p_public_url text)
returns text language plpgsql security definer set search_path='' as $$
declare v_base text; v_derived text;
begin
  select nullif(btrim(value),'') into v_base from public.app_settings where key='unit_photo_public_base';
  v_base := coalesce(v_base, nullif(btrim(coalesce(current_setting('app.supabase_url', true),'')),''));
  if v_base is null then raise exception 'Public URL base is not configured'; end if;
  v_derived := rtrim(v_base,'/')||'/storage/v1/object/public/unit-photos/'||p_storage_path;
  if p_public_url is not null and btrim(p_public_url) <> v_derived then
    raise exception 'Public URL must resolve to the canonical storage object';
  end if;
  return v_derived;
end $$;

-- Zero-config seed: adopt the origin already used by existing photo URLs so deployments that
-- already serve photos keep working without a manual app_settings edit.
insert into public.app_settings(key,value)
select 'unit_photo_public_base', origin from (
  select substring(p.public_url from '^(https://[^/]+)/storage/v1/object/public/') as origin
  from public.unit_photos p
  union all
  select substring(url from '^(https://[^/]+)/storage/v1/object/public/') as origin
  from public.units u cross join lateral unnest(coalesce(u.foto_url,'{}'::text[])) as x(url)
) candidates
where origin is not null
limit 1
on conflict (key) do nothing;

create or replace function public.guard_unit_photo_set_mutation()
returns trigger language plpgsql set search_path = '' as $$
declare v_selected boolean; v_unit_status text;
begin
  if tg_table_name = 'unit_photo_sets' then
    if tg_op = 'DELETE' and old.is_selected then raise exception 'Selected photo set cannot be deleted'; end if;
    if tg_op = 'UPDATE' and old.is_selected and not new.is_selected then
      select status into v_unit_status from public.units where id_unit=old.id_unit;
      if v_unit_status='Listed' then raise exception 'Selected photo set cannot be cleared while unit is Listed'; end if;
    end if;
    if tg_op = 'UPDATE' and old.id_unit is distinct from new.id_unit then
      raise exception 'Photo set unit cannot be reassigned';
    end if;
    if tg_op = 'UPDATE' and new.is_selected and new.deletion_pending then
      raise exception 'Photo set deletion is pending';
    end if;
    return case when tg_op='DELETE' then old else new end;
  end if;
  select s.is_selected or s.deletion_pending into v_selected
    from public.unit_photo_sets s where s.id_set=coalesce(old.id_set,new.id_set) for update;
  if v_selected and tg_op in ('DELETE','UPDATE') then
    if tg_op='DELETE' or old.id_set is distinct from new.id_set or old.position is distinct from new.position then
      raise exception 'Photo set cannot be invalidated while selected or deletion is pending';
    end if;
  end if;
  return case when tg_op='DELETE' then old else new end;
end $$;

create or replace function public.issue_unit_photo_upload(
  p_id_unit text,p_id_set uuid,p_position smallint,p_storage_path text,p_content_type text,p_expires_at timestamptz)
returns public.unit_photo_upload_issues language plpgsql security definer set search_path='' as $$
declare result public.unit_photo_upload_issues;
begin
  perform public.require_photo_manager();
  perform public.assert_unit_photo_object(p_id_unit,p_id_set,p_position,btrim(p_storage_path),p_content_type);
  perform 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit and not deletion_pending for update;
  if not found then raise exception 'Photo set does not belong to unit or is pending deletion'; end if;
  insert into public.unit_photo_upload_issues(storage_path,id_unit,id_set,position,content_type,expires_at)
  values(btrim(p_storage_path),p_id_unit,p_id_set,p_position,p_content_type,p_expires_at)
  returning * into result;
  return result;
end $$;

create or replace function public.select_unit_photo_set(p_id_unit text, p_id_set uuid)
returns public.unit_photo_sets language plpgsql security definer set search_path='' as $$
declare result public.unit_photo_sets; v_count integer;
begin
  perform public.require_photo_manager();
  perform 1 from public.units where id_unit=p_id_unit for update;
  if not found then raise exception using errcode='P0002', message='Unit tidak ditemukan'; end if;
  perform 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit for update;
  if not found then raise exception 'Photo set does not belong to unit'; end if;
  if (select deletion_pending from public.unit_photo_sets where id_set=p_id_set) then raise exception 'Photo set deletion is pending'; end if;
  select count(*) into v_count from public.unit_photos where id_set=p_id_set;
  if v_count<>4 then raise exception 'Photo set must contain exactly four photos'; end if;
  update public.unit_photo_sets set is_selected=false,updated_at=now() where id_unit=p_id_unit and is_selected and id_set<>p_id_set;
  update public.unit_photo_sets set is_selected=true,updated_at=now() where id_set=p_id_set returning * into result;
  return result;
end $$;

create or replace function public.begin_unit_photo_set_deletion(p_id_unit text,p_id_set uuid)
returns table(storage_path text) language plpgsql security definer set search_path='' as $$
declare v_selected boolean;
begin
  perform public.require_photo_manager();
  perform 1 from public.units where id_unit=p_id_unit for update;
  if not found then raise exception using errcode='P0002', message='Unit tidak ditemukan'; end if;
  select is_selected into v_selected from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit for update;
  if not found then raise exception 'Photo set does not belong to unit'; end if;
  if v_selected then raise exception 'Selected photo set cannot be deleted'; end if;
  update public.unit_photo_sets set deletion_pending=true,updated_at=now() where id_set=p_id_set;
  return query select p.storage_path from public.unit_photos p where p.id_set=p_id_set order by p.position;
end $$;

create or replace function public.delete_unit_photo_set(p_id_unit text,p_id_set uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform public.require_photo_manager();
  perform 1 from public.units where id_unit=p_id_unit for update;
  if not found then raise exception using errcode='P0002', message='Unit tidak ditemukan'; end if;
  if not exists(select 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit and deletion_pending and not is_selected for update) then
    raise exception 'Photo set deletion has not been reserved';
  end if;
  delete from public.unit_photo_sets where id_set=p_id_set;
end $$;

create or replace function public.commit_unit_photo(
  p_id_unit text, p_id_set uuid, p_position smallint, p_storage_path text, p_public_url text,
  p_content_type text, p_byte_size bigint, p_checksum text default null)
returns public.unit_photos language plpgsql security definer set search_path='' as $$
declare result public.unit_photos; issued public.unit_photo_upload_issues; v_public_url text;
begin
  perform public.require_photo_manager();
  perform public.assert_unit_photo_object(p_id_unit,p_id_set,p_position,p_storage_path,p_content_type);
  perform 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit and not deletion_pending for update;
  if not found then raise exception 'Photo set does not belong to unit or is pending deletion'; end if;
  select * into issued from public.unit_photo_upload_issues where storage_path=p_storage_path for update;
  if not found or issued.id_unit<>p_id_unit or issued.id_set<>p_id_set or issued.position<>p_position or issued.content_type<>p_content_type then raise exception 'Upload authorization not found'; end if;
  v_public_url := public.unit_photo_public_url(p_storage_path,p_public_url);
  select * into result from public.unit_photos where id_set=p_id_set and position=p_position for update;
  if found then
    if result.storage_path=p_storage_path and result.content_type=p_content_type and result.byte_size=p_byte_size and result.checksum is not distinct from p_checksum then return result; end if;
    raise exception 'Photo position already committed with different object';
  end if;
  if issued.consumed_at is not null or issued.expires_at<=clock_timestamp() then raise exception 'Upload authorization expired or consumed'; end if;
  insert into public.unit_photos(id_set,position,storage_path,public_url,content_type,byte_size,checksum)
  values(p_id_set,p_position,p_storage_path,v_public_url,p_content_type,p_byte_size,p_checksum) returning * into result;
  update public.unit_photo_upload_issues set consumed_at=clock_timestamp() where storage_path=p_storage_path;
  return result;
end $$;

create or replace function public.replace_unit_photo(
  p_id_unit text,p_id_set uuid,p_position smallint,p_storage_path text,p_public_url text,
  p_content_type text,p_byte_size bigint,p_checksum text default null)
returns public.unit_photos language plpgsql security definer set search_path='' as $$
declare result public.unit_photos; issued public.unit_photo_upload_issues; old_path text; v_public_url text;
begin
  perform public.require_photo_manager();
  perform public.assert_unit_photo_object(p_id_unit,p_id_set,p_position,p_storage_path,p_content_type);
  perform 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit and not deletion_pending for update;
  if not found then raise exception 'Photo set does not belong to unit or is pending deletion'; end if;
  select * into issued from public.unit_photo_upload_issues where storage_path=p_storage_path for update;
  if not found or issued.id_unit<>p_id_unit or issued.id_set<>p_id_set or issued.position<>p_position or issued.content_type<>p_content_type then raise exception 'Upload authorization not found'; end if;
  v_public_url := public.unit_photo_public_url(p_storage_path,p_public_url);
  select storage_path into old_path from public.unit_photos where id_set=p_id_set and position=p_position for update;
  if not found then raise exception 'Photo position not found'; end if;
  if old_path=p_storage_path then
    select * into result from public.unit_photos where id_set=p_id_set and position=p_position;
    return result;
  end if;
  if issued.consumed_at is not null or issued.expires_at<=clock_timestamp() then raise exception 'Upload authorization expired or consumed'; end if;
  update public.unit_photos set storage_path=p_storage_path,public_url=v_public_url,content_type=p_content_type,
    byte_size=p_byte_size,checksum=p_checksum,updated_at=now() where id_set=p_id_set and position=p_position returning * into result;
  update public.unit_photo_upload_issues set consumed_at=clock_timestamp(),cleanup_path=old_path where storage_path=p_storage_path;
  return result;
end $$;

revoke all on function public.begin_unit_photo_set_deletion(text,uuid) from public,anon;
revoke all on function public.assert_unit_photo_object(text,uuid,smallint,text,text) from public,anon,authenticated;
revoke all on function public.unit_photo_public_url(text,text) from public,anon,authenticated;
grant execute on function public.begin_unit_photo_set_deletion(text,uuid) to authenticated;
