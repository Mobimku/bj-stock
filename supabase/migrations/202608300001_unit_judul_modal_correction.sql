-- ============================================================
-- Add judul (display title) and correct_unit_modal RPC
-- ============================================================

-- 1. Add judul column to units (nullable, fallback to brand + model in display)
alter table public.units add column if not exists judul text;

-- 2. Extend admin_actions_log aksi check to include edit_unit_modal
alter table public.admin_actions_log drop constraint if exists admin_actions_log_aksi_check;
alter table public.admin_actions_log add constraint admin_actions_log_aksi_check check (aksi in (
  'create_account','deactivate_account','reactivate_account','update_app_setting',
  'finance_reversal','process_return','warranty_unit_replacement','cancel_service',
  'create_reservation','complete_reservation','refund_reservation','forfeit_reservation',
  'edit_unit_identity','edit_unit_modal'
));

-- 3. RPC: correct_unit_modal — atomically update modal_awal, recalculate total_modal,
--    record finance correction, and write audit log. Only allowed for active stock units.
create or replace function public.correct_unit_modal(
  p_id_unit text,
  p_modal_baru numeric
)
returns public.units
language plpgsql
security definer
set search_path = ''
as $$
declare
  unit_record public.units;
  kas_id uuid;
  old_modal numeric;
  diff numeric;
  event_key text;
  txn public.finance_transactions;
begin
  -- Role check: only admin/owner
  if public.current_user_role() not in ('admin', 'owner') then
    raise exception 'Hanya admin dan owner yang dapat mengoreksi modal unit';
  end if;

  -- Validate modal
  if p_modal_baru <= 0 then
    raise exception 'Modal awal harus lebih dari 0';
  end if;

  -- Lock and fetch unit
  select * into unit_record
  from public.units
  where id_unit = btrim(p_id_unit)
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Unit tidak ditemukan';
  end if;

  -- Status check: only active stock units can have modal corrected
  if unit_record.status in ('Terjual', 'Selesai', 'Delisted') then
    raise exception 'Modal unit dengan status % tidak dapat diubah — unit sudah final', unit_record.status;
  end if;

  old_modal := unit_record.modal_awal;

  -- No-op check
  if old_modal = p_modal_baru then
    return unit_record;
  end if;

  -- Update modal_awal. Trigger set_unit_derived_fields recalculates total_modal
  -- automatically (modal_awal ± upgrade_log).
  update public.units
  set modal_awal = p_modal_baru
  where id_unit = p_id_unit
  returning * into unit_record;

  -- Record finance correction for the gap between old and new modal
  -- (original purchase finance entry stays as-is; correction adjusts for the difference)
  diff := p_modal_baru - old_modal;

  if diff <> 0 then
    select id_account into kas_id
    from public.finance_accounts
    where nama = 'Kas Toko'
    limit 1;

    if kas_id is null then
      raise exception 'Akun Kas Toko tidak ditemukan';
    end if;

    event_key := 'unit-modal-correct:' || p_id_unit || ':' || gen_random_uuid()::text;

    select * into txn
    from public.record_finance_txn(
      case when diff > 0 then 'Keluar' else 'Masuk' end,
      'Pembelian Unit',
      kas_id,
      abs(diff),
      'Stock',
      'Unit',
      p_id_unit,
      event_key,
      format(
        'Koreksi modal unit %s: %s → %s (selisih %s)',
        p_id_unit, old_modal::text, p_modal_baru::text, diff::text
      )
    );

    if txn.id_transaksi is null then
      raise exception 'Gagal mencatat koreksi finance';
    end if;
  end if;

  -- Audit log
  perform public.log_admin_action(
    'edit_unit_modal',
    p_id_unit,
    jsonb_build_object(
      'before', old_modal,
      'after', p_modal_baru,
      'diff', diff
    )
  );

  return unit_record;
end;
$$;

-- ============================================================
-- 4. Expose judul in public catalog RPCs (fallback handled client-side)
--    Return type changes (added judul) → drop before recreate.
-- ============================================================

drop function if exists public.get_catalog_units();
drop function if exists public.get_catalog_unit(text);

create or replace function public.get_catalog_units()
returns table (
  id_unit text,
  brand text,
  model text,
  judul text,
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
    u.judul,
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
  judul text,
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
    u.judul,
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

revoke all on function public.correct_unit_modal(text, numeric) from public;
revoke all on function public.correct_unit_modal(text, numeric) from anon;
grant execute on function public.correct_unit_modal(text, numeric) to authenticated;
revoke all on function public.get_catalog_units() from public;
revoke all on function public.get_catalog_unit(text) from public;
grant execute on function public.get_catalog_units() to anon, authenticated;
grant execute on function public.get_catalog_unit(text) to anon, authenticated;

select pg_notify('pgrst', 'reload schema');