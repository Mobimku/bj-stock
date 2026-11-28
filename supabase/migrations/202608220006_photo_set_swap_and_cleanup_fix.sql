-- F2 release blockers: swap of the active photo set while a unit is Listed, and the
-- expired-authorization cleanup that previously aborted itself (FOUND checked after the
-- wrong statement). Supersedes the guard/fn bodies from 202608220004 / 202608220001.

-- ---------------------------------------------------------------------------
-- B2: guard_unit_photo_set_mutation — clearing the selected set stays forbidden
-- for direct table DML on Listed units, but select_unit_photo_set swaps the
-- selection inside one SECURITY DEFINER transaction (unselect old, select new)
-- and therefore runs under the GUC app.photo_set_swap = 'on'. The swap keeps
-- the invariant intact for the whole transaction: the unit never has fewer
-- than one complete selected set, and any failure rolls the whole swap back.
-- ---------------------------------------------------------------------------
create or replace function public.guard_unit_photo_set_mutation()
returns trigger language plpgsql set search_path = '' as $$
declare v_selected boolean; v_unit_status text;
begin
  if tg_table_name = 'unit_photo_sets' then
    if tg_op = 'DELETE' and old.is_selected then raise exception 'Selected photo set cannot be deleted'; end if;
    if tg_op = 'UPDATE' and old.is_selected and not new.is_selected then
      if coalesce(current_setting('app.photo_set_swap', true), '') = 'on' then
        return new;
      end if;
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

-- ---------------------------------------------------------------------------
-- B2 (2/2): select_unit_photo_set sets the swap GUC inside its own (definer)
-- transaction before unselecting the old set, so the guard above lets the
-- atomic unselect+select pair through. Supabase-js calls this RPC as a single
-- transaction, so the GUC never leaks beyond it.
-- ---------------------------------------------------------------------------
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
  perform set_config('app.photo_set_swap','on',true);
  update public.unit_photo_sets set is_selected=false,updated_at=now() where id_unit=p_id_unit and is_selected and id_set<>p_id_set;
  update public.unit_photo_sets set is_selected=true,updated_at=now() where id_set=p_id_set returning * into result;
  return result;
end $$;

-- ---------------------------------------------------------------------------
-- B3: complete_unit_photo_cleanup — order matters. The old body ran DELETE (no
-- row for the replace-branch path) and then checked FOUND, which still
-- reflected the DELETE, so the UPDATE confirmation was never seen and the
-- exception rolled back the whole cleanup forever. Evaluate each statement's
-- success immediately, in its own block, so either branch alone suffices.
-- ---------------------------------------------------------------------------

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
  -- Expired, unconsumed authorization: the pending object is the issued path itself.
  delete from public.unit_photo_upload_issues
  where id_unit=p_id_unit and id_set=p_id_set and storage_path=p_storage_path and consumed_at is null;
  if found then return; end if;
  -- Replace branch: the issued path is committed; the pending object is cleanup_path.
  update public.unit_photo_upload_issues set cleanup_completed_at=clock_timestamp()
  where id_unit=p_id_unit and id_set=p_id_set and storage_path=p_storage_path
    and cleanup_path is not null and cleanup_path<>p_storage_path and cleanup_completed_at is null;
  if not found then raise exception 'Photo cleanup does not belong to unit and set'; end if;
end $$;

-- B2 regression fixture: the guard change above only means something when a real
-- Listed unit can swap sets end to end. Seed nothing here; assertions live in
-- supabase/tests/unit-photo-sets-swap-listed.test.mjs against these exact RPCs.
