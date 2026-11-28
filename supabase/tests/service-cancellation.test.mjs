// Focused executable regression for atomic Owner-only service cancellation.
// RED: run with --without-fix against the old production shape (no Dibatalkan
// status, no cancel_service RPC, transition trigger rejects cancellation).
// GREEN: apply supabase/migrations/202608160001_service_cancel_contract.sql
// then 202608160002_service_cancel_restock_dedupe.sql (production already
// restores stock via adjust_service_part_stock, so 160002 drops the redundant
// restore_service_part_stock trigger from 160001) and verify status, stock
// restoration, receivable, audit idempotency, role gates, money guards, and
// atomic rollback.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const WITHOUT_FIX = process.argv.includes("--without-fix");
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const TEKNISI_ID = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_ID = "44444444-4444-4444-8444-444444444444";
const MIGRATION_URL = new URL("../migrations/202608160001_service_cancel_contract.sql", import.meta.url);
const RESTOCK_DEDUPE_URL = new URL("../migrations/202608160002_service_cancel_restock_dedupe.sql", import.meta.url);

const db = new PGlite();
await db.exec(`
  create schema auth;
  create role authenticated;
  create role anon;
  create function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
  $$;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(auth.jwt() ->> 'sub', '')::uuid
  $$;
  grant usage on schema auth to authenticated;
  grant execute on function auth.jwt(), auth.uid() to authenticated;
  create function public.current_user_role() returns text language sql stable as $$
    select auth.jwt() -> 'app_metadata' ->> 'role'
  $$;
  create function public.require_owner() returns void language plpgsql security definer set search_path = '' as $$
  begin
    if auth.jwt() -> 'app_metadata' ->> 'role' is distinct from 'owner' then
      raise exception 'Aksi ini hanya dapat dilakukan oleh Owner.';
    end if;
  end;
  $$;
  create function public.log_admin_action(
    p_aksi text, p_target text default null, p_detail jsonb default null
  ) returns void language plpgsql security definer set search_path = '' as $$
  begin
    insert into public.admin_actions_log (user_id,user_role,aksi,target,detail)
    values (
      auth.uid(),
      coalesce(auth.jwt() -> 'app_metadata' ->> 'role','unknown'),
      p_aksi,p_target,p_detail
    );
  end;
  $$;

  -- Live production shape before the reconciliation: Dibatalkan is NOT a
  -- valid service_orders.status, the transition trigger is linear-only, and
  -- no cancel_service RPC exists yet.
  create table public.service_orders (
    id_servis text primary key,
    id_unit text,
    id_customer uuid,
    jenis_servis text not null,
    brand_model text not null,
    keluhan text not null,
    biaya_jasa numeric(14,2) not null default 0,
    biaya_part numeric(14,2) not null default 0,
    total_biaya numeric(14,2) generated always as (biaya_jasa + biaya_part) stored,
    diagnosa text,
    tindakan text,
    status text not null default 'Diterima'
      check (status in ('Diterima','Diagnosa','Dikerjakan','Selesai','Diambil')),
    garansi_servis_hari integer not null default 7,
    tanggal_masuk date not null default current_date,
    tanggal_selesai date,
    tanggal_diambil date,
    qr_payload text not null
  );
  create table public.bank_stock (
    id_part text primary key,
    stock_qty integer not null default 0 check (stock_qty >= 0),
    modal_per_unit numeric not null default 0
  );
  create table public.service_part_log (
    id_log uuid primary key default gen_random_uuid(),
    id_servis text not null references public.service_orders(id_servis),
    id_part text not null references public.bank_stock(id_part),
    biaya numeric(14,2) not null check (biaya >= 0),
    tanggal date not null default current_date
  );
  create table public.finance_accounts (
    id_account uuid primary key default gen_random_uuid(),
    nama text not null,
    tipe text not null check (tipe in ('Kas','Bank','E-Wallet')),
    is_active boolean not null default true
  );
  create table public.receivables (
    id_receivable uuid primary key default gen_random_uuid(),
    source_type text not null check (source_type in ('Sales','Servis')),
    source_id text not null,
    id_customer uuid,
    total_tagihan numeric not null check (total_tagihan > 0),
    total_dibayar numeric not null default 0 check (total_dibayar >= 0),
    status text not null default 'Belum Lunas'
      check (status in ('Belum Lunas','Lunas','Dibatalkan')),
    unique (source_type, source_id)
  );
  create table public.finance_transactions (
    id_transaksi uuid primary key default gen_random_uuid(),
    tanggal date not null default current_date,
    arah text not null check (arah in ('Masuk','Keluar')),
    kategori text not null,
    id_account uuid,
    jumlah numeric not null check (jumlah > 0),
    source_module text not null,
    source_type text,
    source_id text,
    source_event_key text unique,
    is_reversal boolean not null default false,
    reversal_of uuid references public.finance_transactions(id_transaksi),
    catatan text,
    created_by uuid,
    created_at timestamptz not null default now()
  );
  create table public.returns (
    id_retur uuid primary key default gen_random_uuid(),
    source_type text not null,
    source_id text not null,
    alasan text not null,
    jumlah_refund numeric not null default 0,
    status text not null check (status in ('Diproses','Selesai','Ditolak')),
    created_by uuid
  );
  create table public.admin_actions_log (
    id_log uuid primary key default gen_random_uuid(),
    user_id uuid not null,
    user_role text not null,
    aksi text not null check (aksi in (
      'create_account','deactivate_account','reactivate_account','update_app_setting',
      'finance_reversal','process_return','warranty_unit_replacement','create_reservation',
      'complete_reservation','refund_reservation','forfeit_reservation'
    )),
    target text,
    detail jsonb,
    created_at timestamptz not null default now()
  );

  -- Linear-only status transition (replacement flow included) that rejects
  -- cancellation before the reconciliation migration.
  create function public.enforce_service_status_transition() returns trigger
  language plpgsql security definer set search_path = '' as $$
  begin
    if new.status = old.status then
      if new.tanggal_selesai is distinct from old.tanggal_selesai
        or new.tanggal_diambil is distinct from old.tanggal_diambil then
        raise exception 'Tanggal status servis tidak boleh diubah manual';
      end if;
      return new;
    end if;
    if old.status in ('Diagnosa','Dikerjakan','Selesai') and new.status = 'Diambil'
      and current_setting('app.warranty_replacement_flow', true) = 'on' then
      new.tanggal_selesai := coalesce(old.tanggal_selesai, new.tanggal_selesai);
      new.tanggal_diambil := coalesce(new.tanggal_diambil, new.tanggal_selesai);
      return new;
    end if;
    new.tanggal_selesai := old.tanggal_selesai;
    new.tanggal_diambil := old.tanggal_diambil;
    if old.status = 'Diterima' and new.status = 'Diagnosa' then
      if nullif(btrim(new.diagnosa), '') is null then raise exception 'Diagnosa wajib diisi'; end if;
    elsif old.status = 'Diagnosa' and new.status = 'Dikerjakan' then
      if nullif(btrim(new.tindakan), '') is null then raise exception 'Tindakan wajib diisi'; end if;
    elsif old.status = 'Dikerjakan' and new.status = 'Selesai' then
      new.tanggal_selesai := (now() at time zone 'Asia/Jakarta')::date;
    elsif old.status = 'Selesai' and new.status = 'Diambil' then
      if public.current_user_role() is not null and public.current_user_role() is distinct from 'admin' then
        raise exception 'Hanya admin yang dapat menyerahkan unit servis';
      end if;
      new.tanggal_diambil := (now() at time zone 'Asia/Jakarta')::date;
    else
      raise exception 'Transisi status servis dari % ke % tidak diizinkan', old.status, new.status;
    end if;
    return new;
  end;
  $$;
  create trigger enforce_service_status_transition
  before update of status on public.service_orders
  for each row execute function public.enforce_service_status_transition();

  -- Parts are consumed once when added to a service (production shape:
  -- adjust_service_part_stock restores +1 on DELETE, so the reconciliation
  -- must NOT add a second restore trigger; 160002 drops the redundant one).
  create function public.adjust_service_part_stock() returns trigger
  language plpgsql security definer set search_path = '' as $$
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
      if not found then raise exception 'Stok part habis'; end if;
    end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end;
  $$;
  create trigger adjust_service_part_stock
  after insert or delete or update on public.service_part_log
  for each row execute function public.adjust_service_part_stock();

  -- Production also locks the order and stamps biaya from modal_per_unit on
  -- part-log writes, and recalculates service_orders.biaya_part from logs.
  create function public.prepare_service_part_log() returns trigger
  language plpgsql security definer set search_path = '' as $$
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
  create trigger prepare_service_part_log
  before insert or delete or update on public.service_part_log
  for each row execute function public.prepare_service_part_log();

  create function public.recalculate_service_part_cost() returns trigger
  language plpgsql security definer set search_path = '' as $$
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
  create trigger recalculate_service_part_cost
  after insert or delete or update on public.service_part_log
  for each row execute function public.recalculate_service_part_cost();

  -- Authoritative 4-argument payment RPC used by POST /api/finance. It can
  -- race with cancellation: a payment accepted after cancellation starts
  -- records money for a voided service. The reconciliation must patch this
  -- exact overload to share the service-finalization lock and reject
  -- Dibatalkan without changing money semantics.
  create function public.record_service_payment(
    p_id_servis text,
    p_jumlah numeric,
    p_event_key text,
    p_id_account uuid default null
  ) returns public.finance_transactions
  language plpgsql security definer set search_path = '' as $$
  declare
    v_receivable public.receivables;
    v_service public.service_orders;
    v_txn public.finance_transactions;
  begin
    if p_jumlah is null or p_jumlah <= 0 then raise exception 'Jumlah pembayaran harus lebih dari 0'; end if;
    if nullif(btrim(p_event_key), '') is null then raise exception 'Event key wajib diisi'; end if;
    select * into v_service from public.service_orders where id_servis = p_id_servis;
    if not found then raise exception using errcode = 'P0002', message = 'Order servis tidak ditemukan'; end if;
    select * into v_receivable from public.receivables where source_type = 'Servis' and source_id = p_id_servis for update;
    if found and v_receivable.total_dibayar + p_jumlah > v_receivable.total_tagihan then
      raise exception 'Pembayaran melebihi sisa tagihan';
    end if;
    if found then
      update public.receivables
      set total_dibayar = total_dibayar + p_jumlah,
          status = case when total_dibayar + p_jumlah >= total_tagihan then 'Lunas' else 'Belum Lunas' end
      where id_receivable = v_receivable.id_receivable;
    else
      insert into public.receivables (source_type, source_id, total_tagihan, total_dibayar, status)
      values ('Servis', p_id_servis, p_jumlah, p_jumlah, 'Lunas');
    end if;
    insert into public.finance_transactions (
      arah, kategori, id_account, jumlah, source_module, source_type, source_id,
      source_event_key, created_by
    ) values (
      'Masuk', 'Pendapatan Servis', p_id_account, p_jumlah, 'Servis', 'ServicePayment',
      p_id_servis, 'service-payment:' || p_event_key, auth.uid()
    ) returning * into v_txn;
    return v_txn;
  end;
  $$;
  revoke all on function public.record_service_payment(text,numeric,text,uuid) from public;
  grant execute on function public.record_service_payment(text,numeric,text,uuid) to authenticated;

  insert into public.finance_accounts (id_account, nama, tipe) values ('${ACCOUNT_ID}', 'Kas Toko', 'Kas');
  insert into public.bank_stock (id_part, stock_qty, modal_per_unit) values
    ('BS-PART-001', 5, 200000),
    ('BS-PART-002', 3, 200000);
  insert into public.service_orders (
    id_servis, jenis_servis, brand_model, keluhan, biaya_jasa, biaya_part,
    status, tanggal_selesai, qr_payload
  ) values
    ('SVC-HAPPY', 'Repair', 'Asus', 'Matikan', 150000, 200000, 'Selesai', '2026-08-15', '/s/SVC-HAPPY'),
    ('SVC-NOLOG', 'Cleaning', 'Lenovo', 'Bersihkan', 100000, 0, 'Selesai', '2026-08-15', '/s/SVC-NOLOG'),
    ('SVC-DIAMBIL', 'Repair', 'HP', 'Ganti layar', 200000, 0, 'Diambil', '2026-08-14', '/s/SVC-DIAMBIL'),
    ('SVC-ALREADY', 'Repair', 'Dell', 'Baterai', 100000, 0, 'Selesai', '2026-08-15', '/s/SVC-ALREADY'),
    ('SVC-PAID', 'Repair', 'Acer', 'Keyboard', 300000, 0, 'Selesai', '2026-08-15', '/s/SVC-PAID'),
    ('SVC-ROLLBACK', 'Repair', 'Toshiba', 'Fan', 120000, 100000, 'Selesai', '2026-08-15', '/s/SVC-ROLLBACK'),
    ('SVC-LINEAR', 'Repair', 'Xiaomi', 'Kamera', 0, 0, 'Diterima', null, '/s/SVC-LINEAR');
  insert into public.service_part_log (id_servis, id_part, biaya) values
    ('SVC-HAPPY', 'BS-PART-001', 200000),
    ('SVC-ROLLBACK', 'BS-PART-002', 100000);
  -- 5 - 1 = 4 after SVC-HAPPY consumes one; 3 - 1 = 2 after SVC-ROLLBACK consumes one.
  insert into public.receivables (source_type, source_id, total_tagihan, total_dibayar, status) values
    ('Servis', 'SVC-HAPPY', 350000, 0, 'Belum Lunas'),
    ('Servis', 'SVC-PAID', 300000, 300000, 'Lunas');
  insert into public.returns (source_type, source_id, alasan, jumlah_refund, status) values
    ('Servis', 'SVC-DIAMBIL', 'Retur lama', 200000, 'Selesai');
  -- The app reads/writes through the API as authenticated; mirror the
  -- RLS-allowed reads/writes with table grants (baseline has no policies).
  grant select on all tables in schema public to authenticated;
  grant update on public.service_orders to authenticated;
  create role app_user;
  grant authenticated to app_user;
  set role app_user;
`);

async function setActor(role, sub = role === "owner" ? OWNER_ID : TEKNISI_ID) {
  await db.query("select set_config('request.jwt.claims', $1, false)", [
    JSON.stringify({ sub, email: `${role}@bjstock.test`, app_metadata: { role } }),
  ]);
}

async function cancelService(idServis, reason, idempotencyKey = null, partsReturned = null) {
  const params = [idServis, reason];
  if (idempotencyKey !== null) params.push(idempotencyKey);
  if (partsReturned !== null) params.push(partsReturned);
  const placeholders = params.map((_, i) => `$${i + 1}`).join(",");
  return db.query(`select * from public.cancel_service(${placeholders})`, params);
}

async function rejects(promise, pattern, message) {
  await assert.rejects(promise, pattern, message);
}

// ============================= RED =============================
// These assert the broken contract of the live shape so the focused test
// proves the fix is needed and that the old path really fails.
await setActor("owner");
const redResult = await db.query(
  "select exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'cancel_service') as has_rpc",
);
assert.equal(redResult.rows[0].has_rpc, false, "RED: old production shape must not have cancel_service yet");
await rejects(
  () => db.query("update public.service_orders set status = 'Dibatalkan' where id_servis = 'SVC-HAPPY'"),
  /check constraint|Dibatalkan|tidak diizinkan|permission denied/,
  "RED: old CHECK/transition must reject Dibatalkan",
);
await rejects(
  () => db.query("insert into public.admin_actions_log (user_id, user_role, aksi, target) values ($1, 'owner', 'cancel_service', 'SVC-HAPPY')", [OWNER_ID]),
  /check constraint|permission denied/,
  "RED: old audit constraint must reject cancel_service",
);

if (WITHOUT_FIX) {
  console.log("RED: old service-cancellation shape confirmed broken (no cancel_service RPC, Dibatalkan rejected, audit action rejected).");
  await db.close();
  process.exit(0);
}

// ============================= GREEN =============================
await db.exec("reset role");
await db.exec(await readFile(MIGRATION_URL, "utf8"));
// Production already restores stock via adjust_service_part_stock on DELETE;
// 160002 removes the redundant restore trigger 160001 added.
await db.exec(await readFile(RESTOCK_DEDUPE_URL, "utf8"));
await db.exec("set role app_user");
await setActor("owner");

// --- Seed one already-cancelled service through the new RPC (Dibatalkan is
// only reachable via cancel_service now, so it cannot exist in the baseline). ---
await cancelService("SVC-ALREADY", "Dibatalkan sebelumnya", randomUUID(), true);

// --- Happy path: unpaid service with part logs, atomic cancellation ---
const stockBefore = await db.query("select stock_qty from public.bank_stock where id_part = 'BS-PART-001'");
assert.equal(stockBefore.rows[0].stock_qty, 4);
const key = randomUUID();
const cancelled = await cancelService("SVC-HAPPY", "Customer batal servis", key, true);
assert.equal(cancelled.rows[0].status, "Dibatalkan");
assert.equal(cancelled.rows[0].biaya_jasa, "0.00");
assert.equal(cancelled.rows[0].biaya_part, "0.00");
assert.equal(cancelled.rows[0].total_biaya, "0.00");
const stockAfter = await db.query("select stock_qty from public.bank_stock where id_part = 'BS-PART-001'");
assert.equal(stockAfter.rows[0].stock_qty, 5, "stock must be restored exactly once per deleted part log");
const partLogCount = await db.query("select count(*)::integer as count from public.service_part_log where id_servis = 'SVC-HAPPY'");
assert.equal(partLogCount.rows[0].count, 0);
const receivable = await db.query("select status from public.receivables where source_type = 'Servis' and source_id = 'SVC-HAPPY'");
assert.equal(receivable.rows[0].status, "Dibatalkan");
const audit = await db.query(
  "select aksi, target, user_role, detail from public.admin_actions_log where aksi = 'cancel_service' and target = 'SVC-HAPPY'",
);
assert.equal(audit.rows.length, 1);
assert.equal(audit.rows[0].user_role, "owner");
assert.equal(audit.rows[0].detail.before.status, "Selesai");
assert.equal(audit.rows[0].detail.before.biaya_part, 200000);
assert.equal(audit.rows[0].detail.before.receivable.status, "Belum Lunas");
assert.equal(audit.rows[0].detail.before.part_logs.length, 1);
assert.equal(audit.rows[0].detail.before.part_logs[0].id_part, "BS-PART-001");
assert.equal(audit.rows[0].detail.after.status, "Dibatalkan");
assert.equal(audit.rows[0].detail.reason, "Customer batal servis");
assert.equal(audit.rows[0].detail.idempotency_key, key);

// --- Idempotent retry with the same key and payload returns the same result ---
const retry = await cancelService("SVC-HAPPY", "Customer batal servis", key, true);
assert.equal(retry.rows[0].status, "Dibatalkan");
const auditCount = await db.query(
  "select count(*)::integer as count from public.admin_actions_log where aksi = 'cancel_service' and target = 'SVC-HAPPY'",
);
assert.equal(auditCount.rows[0].count, 1, "retry with same key must not write a second audit row");

// --- Same key with a different payload must be rejected ---
await rejects(
  () => cancelService("SVC-NOLOG", "Alasan berbeda", key, true),
  /idempotensi|sudah digunakan/i,
  "same idempotency key with different payload must be rejected",
);
// --- New key on an already-cancelled service must be rejected ---
await rejects(
  () => cancelService("SVC-HAPPY", "Alasan lain", randomUUID(), true),
  /sudah dibatalkan/i,
  "already-cancelled service must be rejected for an unknown key",
);

// --- Role gate: teknisi cannot cancel ---
await setActor("teknisi");
await rejects(() => cancelService("SVC-NOLOG", "Tidak berwenang", randomUUID(), true), /Owner/i);
await setActor("owner");

// --- Diambil / completed return guard ---
await rejects(
  () => cancelService("SVC-DIAMBIL", "Coba batalkan", randomUUID(), true),
  /Retur|Diambil/i,
  "Diambil service must be routed to Retur",
);
// --- Part return confirmation: logs exist and partsReturned is false ---
await rejects(
  () => cancelService("SVC-ROLLBACK", "Tanpa konfirmasi part", randomUUID(), false),
  /part/i,
  "physical part return confirmation is mandatory when logs exist",
);
// --- No logs: cancellation proceeds without stock restoration ---
const noLog = await cancelService("SVC-NOLOG", "Dibatalkan tanpa part", randomUUID(), false);
assert.equal(noLog.rows[0].status, "Dibatalkan");

// --- Paid service rejection (receivable total_dibayar != 0) ---
await rejects(
  () => cancelService("SVC-PAID", "Coba batalkan", randomUUID(), true),
  /Retur|dibayar/i,
  "paid service must be rejected and routed to Retur",
);
// --- Net Pendapatan Servis rejection (money already journaled) ---
await db.exec("reset role");
await db.exec(`
  insert into public.finance_transactions (
    arah, kategori, id_account, jumlah, source_module, source_type, source_id, source_event_key
  ) values ('Masuk', 'Pendapatan Servis', '${ACCOUNT_ID}', 300000, 'Servis', 'ServicePayment', 'SVC-ROLLBACK', 'service-payment:svc-rollback-legacy');
`);
await db.exec("set role app_user");
await setActor("owner");
await rejects(
  () => cancelService("SVC-ROLLBACK", "Coba batalkan", randomUUID(), true),
  /Retur|Pendapatan Servis/i,
  "service with net Pendapatan Servis must be rejected",
);

// --- Direct status update to Dibatalkan (no transaction flag) is rejected ---
await rejects(
  () => db.query("update public.service_orders set status = 'Dibatalkan' where id_servis = 'SVC-ROLLBACK'"),
  /tidak diizinkan/i,
  "direct status update without app.service_cancel_flow must be rejected",
);

// --- Payment race: patched record_service_payment rejects Dibatalkan ---
const raceKey = randomUUID();
await rejects(
  () => db.query("select * from public.record_service_payment($1, 100000, $2, $3)", ["SVC-HAPPY", raceKey, ACCOUNT_ID]),
  /Dibatalkan/i,
  "record_service_payment must reject services already cancelled",
);

// --- Idempotency conflict aborts the whole cancellation atomically ---
await db.exec("reset role");
await db.exec(`
  insert into public.admin_actions_log (user_id, user_role, aksi, target, detail)
  values ('${OWNER_ID}', 'owner', 'cancel_service', 'SVC-ROLLBACK',
    jsonb_build_object('idempotency_key', 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'reason', 'conflict-payload'));
`);
await db.exec("set role app_user");
await setActor("owner");
await rejects(
  () => cancelService("SVC-ROLLBACK", "Harus rollback", "ffffffff-ffff-4fff-8fff-ffffffffffff", true),
  /idempotensi|sudah digunakan/i,
  "idempotency conflict must fail the whole cancellation",
);
const rollbackState = await db.query(`
  select
    (select status from public.service_orders where id_servis = 'SVC-ROLLBACK') as status,
    (select count(*)::integer from public.service_part_log where id_servis = 'SVC-ROLLBACK') as part_logs,
    (select stock_qty from public.bank_stock where id_part = 'BS-PART-002') as stock_qty,
    (select count(*)::integer from public.admin_actions_log where target = 'SVC-ROLLBACK' and detail ->> 'reason' = 'Harus rollback') as audit_rows
`);
assert.deepEqual(rollbackState.rows[0], {
  status: "Selesai",
  part_logs: 1,
  stock_qty: 2,
  audit_rows: 0,
});

// --- Existing linear transitions still work after the trigger patch ---
await setActor("owner");
await db.exec("reset role");
await db.exec("set role app_user");
await setActor("admin");
await db.query("update public.service_orders set status = 'Diagnosa', diagnosa = 'Cek kamera' where id_servis = 'SVC-LINEAR'");
await db.query("update public.service_orders set status = 'Dikerjakan', tindakan = 'Ganti kamera' where id_servis = 'SVC-LINEAR'");
await db.query("update public.service_orders set status = 'Selesai' where id_servis = 'SVC-LINEAR'");
await db.query("update public.service_orders set status = 'Diambil' where id_servis = 'SVC-LINEAR'");
const linearEnd = await db.query("select status, tanggal_selesai is not null as has_selesai, tanggal_diambil is not null as has_diambil from public.service_orders where id_servis = 'SVC-LINEAR'");
assert.deepEqual(linearEnd.rows[0], { status: "Diambil", has_selesai: true, has_diambil: true });

await db.close();
console.log("service cancellation contract OK: status, stock restored once, receivable, audit snapshot, idempotency, role/money/Diambil guards, payment race, and atomic rollback verified.");
