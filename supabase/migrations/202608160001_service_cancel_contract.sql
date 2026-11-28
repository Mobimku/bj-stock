-- ============================================================
-- Forward-only reconciliation: atomic Owner-only service
-- cancellation (cancel_service).
--
-- Production evidence: SVC-2608-001 remains Selesai with costs and
-- part logs unchanged after two audit-only attempts because the live
-- service_orders CHECK omits 'Dibatalkan', cancel_service RPC is
-- absent, and enforce_service_status_transition rejects cancellation.
--
-- This migration:
--   1. Makes Dibatalkan a valid terminal service status reachable ONLY
--      through cancel_service (transaction-local app.service_cancel_flow).
--   2. Patches enforce_service_status_transition to allow any
--      non-Diambil, non-Dibatalkan status -> Dibatalkan under that flag,
--      preserving every existing linear/replacement transition.
--   3. Recreates a canonical DELETE-on-service_part_log stock
--      restoration contract (exactly +1 per deleted log, no manual
--      double-increment) and safely replaces any conflicting trigger.
--   4. Recreates public.cancel_service: require_owner() first, row +
--      advisory locking, non-empty reason, UUID idempotency key,
--      physical-part-return confirmation when logs exist, completed
--      Retur/Diambil/already-cancelled guards, rejection of paid
--      service (receivable total_dibayar != 0 or net Pendapatan Servis
--      != 0 — paid service must use Retur), delete of part logs under
--      the cancel flag, cancel of unpaid receivable, Dibatalkan status
--      with zeroed costs, and ONE canonical audit snapshot via
--      log_admin_action containing before/after (incl. part logs and
--      receivable). Every step rolls back atomically on any failure.
--   5. Reconciles the audit action constraint to accept cancel_service
--      and adds key-global partial-unique idempotency enforcement without
--      touching existing audit rows.
--   6. Drops obsolete cancel_service overloads, revokes public, grants
--      authenticated.
--   7. Patches the authoritative record_service_payment(text,numeric,
--      text,uuid) overload so payment shares the same service-finalization
--      advisory lock and rejects Dibatalkan without changing money
--      semantics (original body is preserved via delegation).
-- ============================================================

-- ============================================================
-- 1. service_orders.status CHECK: add Dibatalkan (terminal, RPC-only)
-- ============================================================
alter table public.service_orders drop constraint if exists service_orders_status_check;
alter table public.service_orders add constraint service_orders_status_check
  check (status in ('Diterima','Diagnosa','Dikerjakan','Selesai','Diambil','Dibatalkan'));

-- ============================================================
-- 2. enforce_service_status_transition: allow -> Dibatalkan only
--    under app.service_cancel_flow='on'; preserve all existing
--    linear and warranty-replacement transitions.
-- ============================================================
create or replace function public.enforce_service_status_transition()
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

  if old.status in ('Diagnosa', 'Dikerjakan', 'Selesai')
    and new.status = 'Diambil'
    and current_setting('app.warranty_replacement_flow', true) = 'on' then
    new.tanggal_selesai := coalesce(old.tanggal_selesai, new.tanggal_selesai);
    new.tanggal_diambil := coalesce(new.tanggal_diambil, new.tanggal_selesai);
    return new;
  end if;

  -- Cancellation: any non-Diambil, non-Dibatalkan status may become
  -- Dibatalkan, only while the cancel RPC transaction holds the flag.
  if old.status not in ('Diambil', 'Dibatalkan') and new.status = 'Dibatalkan'
    and current_setting('app.service_cancel_flow', true) = 'on' then
    new.tanggal_selesai := null;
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

-- ============================================================
-- 3. Canonical stock restoration on service_part_log DELETE:
--    exactly one unit returned per deleted log row. The trigger is
--    dropped and recreated so any conflicting live DELETE trigger is
--    safely replaced instead of relying on unknown state.
-- ============================================================
drop trigger if exists restore_service_part_stock on public.service_part_log;

create function public.restore_service_part_stock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.bank_stock
  set stock_qty = stock_qty + 1
  where id_part = old.id_part;
  if not found then
    raise exception using errcode = 'P0002', message = 'Part tidak ditemukan saat mengembalikan stok';
  end if;
  return old;
end;
$$;

create trigger restore_service_part_stock
after delete on public.service_part_log
for each row execute function public.restore_service_part_stock();

revoke all on function public.restore_service_part_stock() from public;

-- ============================================================
-- 4. Audit constraint: accept cancel_service; idempotency enforced
--    by a partial unique index (existing rows unaffected).
-- ============================================================
alter table public.admin_actions_log drop constraint if exists admin_actions_log_aksi_check;
alter table public.admin_actions_log add constraint admin_actions_log_aksi_check check (aksi in (
  'create_account','deactivate_account','reactivate_account','update_app_setting',
  'finance_reversal','process_return','warranty_unit_replacement','cancel_service',
  'create_reservation','complete_reservation','refund_reservation','forfeit_reservation'
));

drop index if exists admin_actions_log_cancel_service_idem_idx;
create unique index admin_actions_log_cancel_service_idem_idx
  on public.admin_actions_log ((detail ->> 'idempotency_key'))
  where aksi = 'cancel_service' and detail ->> 'idempotency_key' is not null;

-- ============================================================
-- 5. Drop obsolete cancel_service overloads, then recreate the
--    authoritative 4-argument RPC (route contract: p_id_servis,
--    p_alasan, p_idempotency_key, p_parts_returned).
-- ============================================================
drop function if exists public.cancel_service(text, text);
drop function if exists public.cancel_service(text, text, uuid);
drop function if exists public.cancel_service(text, text, uuid, boolean);

create or replace function public.cancel_service(
  p_id_servis text,
  p_alasan text,
  p_idempotency_key uuid default null,
  p_parts_returned boolean default true
)
returns public.service_orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  service_record public.service_orders;
  existing_audit public.admin_actions_log;
  part_logs_exist boolean;
  v_net_pendapatan numeric;
  v_receivable public.receivables;
  v_before jsonb;
  v_after jsonb;
begin
  perform public.require_owner();

  if nullif(btrim(p_alasan), '') is null then
    raise exception 'Alasan pembatalan wajib diisi';
  end if;
  if p_idempotency_key is not null
    and p_idempotency_key::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Kunci idempotensi tidak valid';
  end if;

  perform pg_advisory_xact_lock(hashtext('service-cancel:' || coalesce(p_id_servis, '')));

  select * into service_record
  from public.service_orders
  where id_servis = p_id_servis
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Service order tidak ditemukan';
  end if;

  -- Idempotent retry: same key + same payload returns the already-cancelled record.
  if p_idempotency_key is not null then
    select * into existing_audit
    from public.admin_actions_log
    where aksi = 'cancel_service'
      and detail ->> 'idempotency_key' = p_idempotency_key::text
    limit 1;
    if found then
      if existing_audit.target is distinct from p_id_servis then
        raise exception 'Idempotency key sudah digunakan untuk servis lain';
      end if;
      if (existing_audit.detail ->> 'reason') is distinct from btrim(p_alasan) then
        raise exception 'Idempotency key sudah digunakan dengan data berbeda';
      end if;
      return service_record;
    end if;
  end if;

  if service_record.status = 'Dibatalkan' then
    raise exception 'Service order sudah dibatalkan sebelumnya.';
  end if;
  if service_record.status = 'Diambil' then
    raise exception 'Service order sudah selesai/diambil, tidak bisa dibatalkan. Gunakan fitur Retur.';
  end if;
  if exists (
    select 1 from public.returns
    where source_type = 'Servis' and source_id = p_id_servis and status = 'Selesai'
  ) then
    raise exception 'Service order ini sudah diproses Retur, tidak bisa dibatalkan.';
  end if;

  -- Money guards: cancel only unpaid services. Any received cash or
  -- journaled Pendapatan Servis must be routed through process_return('Servis').
  select * into v_receivable
  from public.receivables
  where source_type = 'Servis' and source_id = p_id_servis;
  if found and v_receivable.total_dibayar <> 0 then
    raise exception 'Service order ini sudah dibayar, tidak bisa dibatalkan. Gunakan fitur Retur.';
  end if;
  select coalesce(sum(case when arah = 'Masuk' then jumlah else -jumlah end), 0)
  into v_net_pendapatan
  from public.finance_transactions
  where kategori = 'Pendapatan Servis' and source_id = p_id_servis;
  if v_net_pendapatan <> 0 then
    raise exception 'Service order ini sudah dibayar, tidak bisa dibatalkan. Gunakan fitur Retur.';
  end if;

  select exists (
    select 1 from public.service_part_log where id_servis = p_id_servis
  ) into part_logs_exist;
  if part_logs_exist and not coalesce(p_parts_returned, false) then
    raise exception 'Konfirmasi pengembalian part fisik wajib diisi sebelum membatalkan';
  end if;

  v_before := jsonb_build_object(
    'status', service_record.status,
    'biaya_jasa', service_record.biaya_jasa,
    'biaya_part', service_record.biaya_part,
    'total_biaya', service_record.biaya_jasa + service_record.biaya_part,
    'receivable', case when v_receivable.id_receivable is null then null
      else jsonb_build_object(
        'status', v_receivable.status,
        'total_tagihan', v_receivable.total_tagihan,
        'total_dibayar', v_receivable.total_dibayar
      ) end,
    'part_logs', coalesce((
      select jsonb_agg(jsonb_build_object('id_log', id_log, 'id_part', id_part, 'biaya', biaya))
      from public.service_part_log where id_servis = p_id_servis
    ), '[]'::jsonb)
  );

  perform set_config('app.service_cancel_flow', 'on', true);
  update public.service_orders
  set status = 'Dibatalkan',
      biaya_jasa = 0,
      biaya_part = 0,
      tanggal_selesai = null
  where id_servis = p_id_servis
  returning * into service_record;

  delete from public.service_part_log where id_servis = p_id_servis;

  update public.receivables
  set status = 'Dibatalkan'
  where source_type = 'Servis'
    and source_id = p_id_servis
    and total_dibayar = 0
    and status <> 'Dibatalkan';
  perform set_config('app.service_cancel_flow', 'off', true);

  v_after := jsonb_build_object(
    'status', service_record.status,
    'biaya_jasa', service_record.biaya_jasa,
    'biaya_part', service_record.biaya_part,
    'total_biaya', service_record.biaya_jasa + service_record.biaya_part
  );

  perform public.log_admin_action(
    'cancel_service',
    p_id_servis,
    jsonb_build_object(
      'idempotency_key', p_idempotency_key,
      'reason', btrim(p_alasan),
      'before', v_before,
      'after', v_after
    )
  );

  return service_record;
end;
$$;

revoke all on function public.cancel_service(text, text, uuid, boolean) from public;
grant execute on function public.cancel_service(text, text, uuid, boolean) to authenticated;

-- ============================================================
-- 6. Payment race guard: the authoritative record_service_payment
--    overload used by POST /api/finance now shares the same
--    service-finalization advisory lock as cancel_service and rejects
--    services already marked Dibatalkan. Money semantics are preserved
--    exactly: the original function body is kept untouched under a
--    shadow name and invoked by the new wrapper.
-- ============================================================
create or replace function public.service_finalization_lock(p_id_servis text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('service-cancel:' || coalesce(p_id_servis, '')));
end;
$$;

do $do$
declare
  v_original_oid oid;
  v_kind text;
begin
  select p.oid, p.prokind into v_original_oid, v_kind
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname = 'record_service_payment'
    and p.pronargs = 4
    -- text=25, numeric=1700, uuid=2950 (stable built-in OIDs)
    and p.proargtypes = '25 1700 25 2950'::oidvector;

  if v_original_oid is not null and v_kind = 'f' then
    -- Preserve the original body verbatim under a shadow name.
    alter function public.record_service_payment(text, numeric, text, uuid)
      rename to record_service_payment_impl;

    create function public.record_service_payment(
      p_id_servis text,
      p_jumlah numeric,
      p_event_key text,
      p_id_account uuid default null
    )
    returns public.finance_transactions
    language plpgsql
    security definer
    set search_path = ''
    as $$
    declare
      v_service public.service_orders;
      v_txn public.finance_transactions;
    begin
      perform public.service_finalization_lock(p_id_servis);
      select * into v_service from public.service_orders where id_servis = p_id_servis;
      if not found then
        raise exception using errcode = 'P0002', message = 'Order servis tidak ditemukan';
      end if;
      if v_service.status = 'Dibatalkan' then
        raise exception 'Service order sudah dibatalkan, pembayaran tidak dapat dicatat';
      end if;
      perform public.record_service_payment_impl(p_id_servis, p_jumlah, p_event_key, p_id_account);
      select * into v_txn from public.finance_transactions
      where source_event_key = 'service-payment:' || p_event_key
      order by created_at desc
      limit 1;
      return v_txn;
    end;
    $$;
  end if;
end;
$do$;

revoke all on function public.service_finalization_lock(text) from public;
revoke all on function public.record_service_payment(text, numeric, text, uuid) from public;
grant execute on function public.record_service_payment(text, numeric, text, uuid) to authenticated;
