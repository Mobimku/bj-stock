-- Normalized canonical photo-set metadata for F-STK-05.
create table if not exists public.unit_photo_sets (
  id_set uuid primary key default gen_random_uuid(),
  id_unit text not null references public.units(id_unit) on update cascade on delete cascade,
  display_ordinal bigint generated always as identity,
  is_selected boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id_unit, display_ordinal)
);

create table if not exists public.unit_photos (
  id_photo uuid primary key default gen_random_uuid(),
  id_set uuid not null references public.unit_photo_sets(id_set) on delete cascade,
  position smallint not null check (position between 1 and 4),
  storage_path text not null check (storage_path = btrim(storage_path) and storage_path <> ''),
  public_url text not null check (public_url = btrim(public_url) and public_url <> ''),
  content_type text,
  byte_size bigint check (byte_size is null or byte_size > 0),
  checksum text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id_set, position),
  unique (storage_path)
);

create unique index if not exists unit_photo_sets_one_selected_per_unit
  on public.unit_photo_sets(id_unit) where is_selected;
create index if not exists unit_photo_sets_unit_order_idx
  on public.unit_photo_sets(id_unit, display_ordinal);
create index if not exists unit_photos_set_position_idx
  on public.unit_photos(id_set, position);

create table if not exists public.unit_photo_upload_issues (
  storage_path text primary key,
  id_unit text not null references public.units(id_unit) on update cascade on delete cascade,
  id_set uuid not null references public.unit_photo_sets(id_set) on delete cascade,
  position smallint not null check (position between 1 and 4),
  content_type text not null check (content_type in ('image/jpeg','image/png','image/webp')),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  cleanup_path text,
  cleanup_completed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id_set, position, storage_path)
);
create index if not exists unit_photo_upload_issues_cleanup_idx
  on public.unit_photo_upload_issues(expires_at) where consumed_at is null or (cleanup_path is not null and cleanup_completed_at is null);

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
    return case when tg_op='DELETE' then old else new end;
  end if;
  select s.is_selected into v_selected from public.unit_photo_sets s where s.id_set=coalesce(old.id_set,new.id_set);
  if v_selected and tg_op in ('DELETE','UPDATE') then
    if tg_op='DELETE' or old.id_set is distinct from new.id_set or old.position is distinct from new.position then
      raise exception 'Selected photo set cannot be invalidated';
    end if;
  end if;
  return case when tg_op='DELETE' then old else new end;
end $$;

drop trigger if exists guard_unit_photo_set_mutation on public.unit_photo_sets;
create trigger guard_unit_photo_set_mutation before update or delete on public.unit_photo_sets
for each row execute function public.guard_unit_photo_set_mutation();
drop trigger if exists guard_unit_photo_mutation on public.unit_photos;
create trigger guard_unit_photo_mutation before update or delete on public.unit_photos
for each row execute function public.guard_unit_photo_set_mutation();

create or replace function public.require_photo_manager()
returns void language plpgsql security definer set search_path='' as $$
begin
  if public.current_user_role() not in ('admin','owner') then
    raise exception 'Hanya admin dan owner yang dapat mengelola foto unit';
  end if;
end $$;

create or replace function public.create_unit_photo_set(p_id_unit text)
returns public.unit_photo_sets language plpgsql security definer set search_path='' as $$
declare result public.unit_photo_sets;
begin
  perform public.require_photo_manager();
  perform 1 from public.units where id_unit=p_id_unit for update;
  if not found then raise exception using errcode='P0002', message='Unit tidak ditemukan'; end if;
  insert into public.unit_photo_sets(id_unit) values(p_id_unit) returning * into result;
  return result;
end $$;

create or replace function public.issue_unit_photo_upload(
  p_id_unit text,p_id_set uuid,p_position smallint,p_storage_path text,p_content_type text,p_expires_at timestamptz)
returns public.unit_photo_upload_issues language plpgsql security definer set search_path='' as $$
declare result public.unit_photo_upload_issues;
begin
  perform public.require_photo_manager();
  perform 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit for update;
  if not found then raise exception 'Photo set does not belong to unit'; end if;
  insert into public.unit_photo_upload_issues(storage_path,id_unit,id_set,position,content_type,expires_at)
  values(btrim(p_storage_path),p_id_unit,p_id_set,p_position,p_content_type,p_expires_at)
  returning * into result;
  return result;
end $$;

create or replace function public.cancel_unit_photo_upload(p_id_unit text,p_id_set uuid,p_storage_path text)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform public.require_photo_manager();
  delete from public.unit_photo_upload_issues
  where id_unit=p_id_unit and id_set=p_id_set and storage_path=p_storage_path and consumed_at is null;
end $$;

create or replace function public.commit_unit_photo(
  p_id_unit text, p_id_set uuid, p_position smallint, p_storage_path text, p_public_url text,
  p_content_type text, p_byte_size bigint, p_checksum text default null)
returns public.unit_photos language plpgsql security definer set search_path='' as $$
declare result public.unit_photos; issued public.unit_photo_upload_issues;
begin
  perform public.require_photo_manager();
  perform 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit for update;
  if not found then raise exception 'Photo set does not belong to unit'; end if;
  select * into issued from public.unit_photo_upload_issues where storage_path=p_storage_path for update;
  if not found or issued.id_unit<>p_id_unit or issued.id_set<>p_id_set or issued.position<>p_position or issued.content_type<>p_content_type then
    raise exception 'Upload authorization not found';
  end if;
  select * into result from public.unit_photos where id_set=p_id_set and position=p_position for update;
  if found then
    if result.storage_path=p_storage_path and result.content_type=p_content_type and result.byte_size=p_byte_size and result.checksum is not distinct from p_checksum then return result; end if;
    raise exception 'Photo position already committed with different object';
  end if;
  if issued.consumed_at is not null or issued.expires_at<=clock_timestamp() then raise exception 'Upload authorization expired or consumed'; end if;
  insert into public.unit_photos(id_set,position,storage_path,public_url,content_type,byte_size,checksum)
  values(p_id_set,p_position,btrim(p_storage_path),btrim(p_public_url),p_content_type,p_byte_size,p_checksum)
  returning * into result;
  update public.unit_photo_upload_issues set consumed_at=clock_timestamp() where storage_path=p_storage_path;
  return result;
end $$;

create or replace function public.commit_unit_photo(p_id_unit text,p_id_set uuid,p_position smallint,p_storage_path text,p_public_url text)
returns public.unit_photos language plpgsql security definer set search_path='' as $$
begin
  if p_position is null then raise exception 'null value violates not-null photo position'; end if;
  if p_position not between 1 and 4 then raise exception 'Photo position must be between 1 and 4'; end if;
  raise exception 'Verified upload metadata and authorization are required';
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
  select count(*) into v_count from public.unit_photos where id_set=p_id_set;
  if v_count<>4 then raise exception 'Photo set must contain exactly four photos'; end if;
  update public.unit_photo_sets set is_selected=false,updated_at=now() where id_unit=p_id_unit and is_selected and id_set<>p_id_set;
  update public.unit_photo_sets set is_selected=true,updated_at=now() where id_set=p_id_set returning * into result;
  return result;
end $$;

create or replace function public.clear_unit_photo_set_selection(p_id_unit text)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform public.require_photo_manager();
  perform 1 from public.units where id_unit=p_id_unit and status<>'Listed' for update;
  if not found then raise exception 'Selection can only be cleared while unit is not Listed'; end if;
  update public.unit_photo_sets set is_selected=false,updated_at=now() where id_unit=p_id_unit and is_selected;
end $$;

create or replace function public.replace_unit_photo(
  p_id_unit text,p_id_set uuid,p_position smallint,p_storage_path text,p_public_url text,
  p_content_type text,p_byte_size bigint,p_checksum text default null)
returns public.unit_photos language plpgsql security definer set search_path='' as $$
declare result public.unit_photos; issued public.unit_photo_upload_issues; old_path text;
begin
  perform public.require_photo_manager();
  perform 1 from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit for update;
  if not found then raise exception 'Photo set does not belong to unit'; end if;
  select * into issued from public.unit_photo_upload_issues where storage_path=p_storage_path for update;
  if not found or issued.id_unit<>p_id_unit or issued.id_set<>p_id_set or issued.position<>p_position or issued.content_type<>p_content_type then raise exception 'Upload authorization not found'; end if;
  select storage_path into old_path from public.unit_photos where id_set=p_id_set and position=p_position for update;
  if not found then raise exception 'Photo position not found'; end if;
  if old_path=p_storage_path then
    select * into result from public.unit_photos where id_set=p_id_set and position=p_position;
    return result;
  end if;
  if issued.consumed_at is not null or issued.expires_at<=clock_timestamp() then raise exception 'Upload authorization expired or consumed'; end if;
  update public.unit_photos set storage_path=btrim(p_storage_path),public_url=btrim(p_public_url),content_type=p_content_type,
    byte_size=p_byte_size,checksum=p_checksum,updated_at=now() where id_set=p_id_set and position=p_position returning * into result;
  update public.unit_photo_upload_issues set consumed_at=clock_timestamp(),cleanup_path=old_path where storage_path=p_storage_path;
  return result;
end $$;

create or replace function public.get_unit_photo_cleanup(p_id_unit text,p_id_set uuid)
returns table(issue_path text,cleanup_path text) language plpgsql security definer set search_path='' as $$
begin
  perform public.require_photo_manager();
  return query select i.storage_path,
    case when i.cleanup_path is not null and i.cleanup_completed_at is null then i.cleanup_path else i.storage_path end
  from public.unit_photo_upload_issues i
  where i.id_unit=p_id_unit and i.id_set=p_id_set
    and ((i.consumed_at is null and i.expires_at<=clock_timestamp()) or (i.cleanup_path is not null and i.cleanup_completed_at is null));
end $$;

create or replace function public.complete_unit_photo_cleanup(p_id_unit text,p_id_set uuid,p_storage_path text)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform public.require_photo_manager();
  delete from public.unit_photo_upload_issues
  where id_unit=p_id_unit and id_set=p_id_set and storage_path=p_storage_path and consumed_at is null;
  update public.unit_photo_upload_issues set cleanup_completed_at=clock_timestamp()
  where id_unit=p_id_unit and id_set=p_id_set and storage_path=p_storage_path and cleanup_path is not null;
  if not found then raise exception 'Photo cleanup does not belong to unit and set'; end if;
end $$;

create or replace function public.delete_unit_photo_set(p_id_unit text,p_id_set uuid)
returns void language plpgsql security definer set search_path='' as $$
declare v_selected boolean;
begin
  perform public.require_photo_manager();
  perform 1 from public.units where id_unit=p_id_unit for update;
  select is_selected into v_selected from public.unit_photo_sets where id_set=p_id_set and id_unit=p_id_unit for update;
  if not found then raise exception 'Photo set does not belong to unit'; end if;
  if v_selected then raise exception 'Selected photo set cannot be deleted'; end if;
  delete from public.unit_photo_sets where id_set=p_id_set;
end $$;

-- Deterministic legacy backfill: one set per non-empty array, exact order and URL preserved.
insert into public.unit_photo_sets(id_unit,is_selected)
select u.id_unit, cardinality(u.foto_url)=4
from public.units u
where coalesce(cardinality(u.foto_url),0) between 1 and 4
  and not exists(select 1 from public.unit_photo_sets s where s.id_unit=u.id_unit);

insert into public.unit_photos(id_set,position,storage_path,public_url)
select s.id_set,x.ordinality::smallint,
       'legacy/'||md5(x.url),x.url
from public.unit_photo_sets s
join public.units u on u.id_unit=s.id_unit
cross join lateral unnest(u.foto_url) with ordinality as x(url,ordinality)
where x.ordinality between 1 and 4
  and not exists(select 1 from public.unit_photos p where p.id_set=s.id_set and p.position=x.ordinality);

create or replace view public.unit_photo_set_remediation as
select u.id_unit,u.status,count(p.id_photo)::integer as photo_count
from public.units u
left join public.unit_photo_sets s on s.id_unit=u.id_unit
left join public.unit_photos p on p.id_set=s.id_set
where u.status='Listed'
group by u.id_unit,u.status
having count(p.id_photo)<>4 or count(*) filter(where s.is_selected)=0;

create or replace function public.require_listed_unit_photo_set()
returns trigger language plpgsql set search_path='' as $$
declare v_count integer;
begin
  if new.status='Listed' and old.status is distinct from 'Listed' then
    if new.harga_listing is null or new.harga_listing<=0 then raise exception 'harga_listing wajib diisi sebelum Listed'; end if;
    select count(*) into v_count from public.unit_photo_sets s
      where s.id_unit=new.id_unit and s.is_selected
        and (select count(*) from public.unit_photos p where p.id_set=s.id_set)=4;
    if v_count<>1 then raise exception 'Unit requires one complete selected photo set before Listed'; end if;
  end if;
  return new;
end $$;
drop trigger if exists require_listed_unit_photo_set on public.units;
create trigger require_listed_unit_photo_set before update of status on public.units
for each row execute function public.require_listed_unit_photo_set();

alter table public.unit_photo_sets enable row level security;
alter table public.unit_photos enable row level security;
alter table public.unit_photo_upload_issues enable row level security;
drop policy if exists "authenticated users read unit photo sets" on public.unit_photo_sets;
create policy "authenticated users read unit photo sets" on public.unit_photo_sets for select to authenticated
using(public.current_user_role() in ('admin','owner','teknisi'));
drop policy if exists "admins manage unit photo sets" on public.unit_photo_sets;
create policy "admins manage unit photo sets" on public.unit_photo_sets for all to authenticated
using(public.current_user_role() in ('admin','owner')) with check(public.current_user_role() in ('admin','owner'));
drop policy if exists "photo managers read upload issues" on public.unit_photo_upload_issues;
create policy "photo managers read upload issues" on public.unit_photo_upload_issues for select to authenticated
using(public.current_user_role() in ('admin','owner'));
drop policy if exists "authenticated users read unit photos" on public.unit_photos;
create policy "authenticated users read unit photos" on public.unit_photos for select to authenticated
using(public.current_user_role() in ('admin','owner','teknisi'));
drop policy if exists "admins manage unit photos" on public.unit_photos;
create policy "admins manage unit photos" on public.unit_photos for all to authenticated
using(public.current_user_role() in ('admin','owner')) with check(public.current_user_role() in ('admin','owner'));

revoke all on public.unit_photo_sets,public.unit_photos,public.unit_photo_upload_issues from anon;
grant select on public.unit_photo_sets,public.unit_photos to authenticated;
revoke all on public.unit_photo_upload_issues from authenticated;
revoke insert,update,delete on public.unit_photo_sets,public.unit_photos from authenticated;
revoke all on function public.require_photo_manager(),public.create_unit_photo_set(text),public.issue_unit_photo_upload(text,uuid,smallint,text,text,timestamptz),public.cancel_unit_photo_upload(text,uuid,text),public.commit_unit_photo(text,uuid,smallint,text,text),public.commit_unit_photo(text,uuid,smallint,text,text,text,bigint,text),public.select_unit_photo_set(text,uuid),public.clear_unit_photo_set_selection(text),public.replace_unit_photo(text,uuid,smallint,text,text,text,bigint,text),public.get_unit_photo_cleanup(text,uuid),public.complete_unit_photo_cleanup(text,uuid,text),public.delete_unit_photo_set(text,uuid) from public,anon;
revoke all on function public.require_photo_manager() from authenticated;
grant execute on function public.create_unit_photo_set(text),public.issue_unit_photo_upload(text,uuid,smallint,text,text,timestamptz),public.cancel_unit_photo_upload(text,uuid,text),public.commit_unit_photo(text,uuid,smallint,text,text),public.commit_unit_photo(text,uuid,smallint,text,text,text,bigint,text),public.select_unit_photo_set(text,uuid),public.clear_unit_photo_set_selection(text),public.replace_unit_photo(text,uuid,smallint,text,text,text,bigint,text),public.get_unit_photo_cleanup(text,uuid),public.complete_unit_photo_cleanup(text,uuid,text),public.delete_unit_photo_set(text,uuid) to authenticated;
