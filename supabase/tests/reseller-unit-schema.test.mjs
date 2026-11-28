// Reseller unit schema contract (Optimus catalog mirror).
// RED first: this suite loads the forward migration that introduces jenis_unit.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();

const migrationFiles = [
  "202607100001_initial_inventory.sql",
  "202607100002_auth_roles.sql",
  "202607100003_create_unit.sql",
  "202607100004_unit_photos.sql",
  "202607100005_unit_status.sql",
  "202607100006_bank_stock_functions.sql",
  "202607100007_upgrade_triggers.sql",
  "202607100008_phase1_hardening.sql",
  "202607100009_sales_warranty.sql",
  "202607110001_service_module.sql",
  "202607110002_crm_customer_identity.sql",
  "202607110003_unit_listing_price.sql",
  "202607110004_dynamic_sales_warranty.sql",
  "202607110005_finance_module.sql",
  "202607110006_dashboard_reports.sql",
  "202607110007_unit_delisting.sql",
  "202607110008_fix_storage_policies.sql",
  "202607120009_unit_spec_history_stricter_delist.sql",
  "202607120010_fase8_owner.sql",
  "202607120011_owner_rls_patch.sql",
  "202607120012_cancel_sales_service_customer_crud.sql",
  "202607130013_fase9_catalog.sql",
  "202607130014_fase9b_warranty_setting.sql",
  "202607140015_fase9_1_catalog_analytics.sql",
  "202607140016_warranty_unit_replacement.sql",
  "202607150001_f_sls_02_reconciliation.sql",
  "202607150002_fase9_2_release_fix.sql",
  "202607150003_release_contract_alignment.sql",
  "202607150004_fase9_4_sales_ux_fixes.sql",
  "202607150005_manual_spec_downgrade.sql",
  "202607150006_manual_spec_downgrade_auth_fix.sql",
  "202607160001_catalog_presentation_settings.sql",
  "202607160002_fase9_14_report_exports.sql",
  "202607200001_fix_resale_constraint.sql",
  "202607200002_fix_bank_stock_price_update.sql",
  "202607200003_fill_bank_stock_price_gap.sql",
  "202607230001_catalog_traffic_source.sql",
  "202607260001_dp_reservation.sql",
  "202607270001_sales_reservation_integration.sql",
  "202607280001_reservation_audit_log_fix.sql",
  "202608050001_restore_delist_unit.sql",
  "202608080001_release_aware_resale.sql",
  "202608160001_service_cancel_contract.sql",
  "202608160002_service_cancel_restock_dedupe.sql",
  "202608220001_unit_photo_sets.sql",
  "202608220003_catalog_selected_photo_sets.sql",
  "202608220004_photo_set_f2_hardening.sql",
  "202608220005_photo_manager_null_safe_role.sql",
  "202608220006_photo_set_swap_and_cleanup_fix.sql",
  "202608300001_unit_judul_modal_correction.sql",
  "202608310001_reseller_unit_optimus_mirror.sql",
  "202608310002_optimus_mirror_hardening.sql",
];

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
  create schema storage;
  create table storage.buckets (
    id text primary key,
    name text not null,
    public boolean not null,
    file_size_limit bigint,
    allowed_mime_types text[]
  );
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
  create table auth.users (id uuid primary key, email text);
  insert into auth.users (id, email) values
    ('22222222-2222-4222-8222-222222222222', 'admin@bjstock.test'),
    ('11111111-1111-4111-8111-111111111111', 'teknisi@bjstock.test');
`);

for (const file of migrationFiles) {
  const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8");
  await db.exec(sql);
}

const ADMIN_CLAIMS = `select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","email":"admin@bjstock.test","app_metadata":{"role":"admin"}}', false);`;
await db.exec(ADMIN_CLAIMS);

// Existing and newly-created ordinary stock default to Stok and keep purchase journaling.
await db.exec(`
  insert into public.units (id_unit, brand, modal_awal, total_modal, status, tanggal_masuk)
  values ('BJ-STOCK-2608-001', 'Lenovo', 3000000, 3000000, 'Masuk', '2026-08-31');
`);
const stock = (await db.query(`select jenis_unit, modal_awal, total_modal, qr_payload from public.units where id_unit='BJ-STOCK-2608-001'`)).rows[0];
assert.equal(stock.jenis_unit, "Stok");
assert.equal(Number(stock.modal_awal), 3000000);
assert.equal(Number(stock.total_modal), 3000000);
assert.equal(stock.qr_payload, "BJ-STOCK-2608-001");
const stockJournal = await db.query(`select jumlah from public.finance_transactions where source_event_key='unit-purchase:BJ-STOCK-2608-001'`);
assert.equal(stockJournal.rows.length, 1);
assert.equal(Number(stockJournal.rows[0].jumlah), 3000000);

await assert.rejects(
  db.exec(`insert into public.units (id_unit, brand, modal_awal, total_modal, status) values ('BJ-BAD-NULL','Acer',null,null,'Masuk')`),
  /units_kind_finance_check|check constraint/i,
);

// Reseller has canonical source identity, no modal/QR/purchase journal, and starts Delisted until photos are ready.
const reseller = await db.query(`select * from public.create_reseller_unit(
  'optimus-admin', '27917435627874111', 'OC3196',
  'HP', 'EliteBook 820 G6', 'OC3196 HP ELITEBOOK 820 G6',
  'Intel Core i7-7500U; RAM 8GB; SSD 256GB', 3200000, 2800000
)`);
assert.equal(reseller.rows.length, 1);
assert.equal(reseller.rows[0].id_unit, "RS-OPT-27917435627874111");
assert.equal(reseller.rows[0].jenis_unit, "Reseller");
assert.equal(reseller.rows[0].status, "Delisted");
assert.equal(reseller.rows[0].modal_awal, null);
assert.equal(reseller.rows[0].total_modal, null);
assert.equal(reseller.rows[0].qr_payload, null);
assert.equal(reseller.rows[0].serial_number, null);
assert.equal(reseller.rows[0].sumber_beli, null);
assert.equal(Number(reseller.rows[0].harga_listing), 2800000);
assert.equal((await db.query(`select count(*)::int as c from public.finance_transactions where source_id='RS-OPT-27917435627874111'`)).rows[0].c, 0);

await assert.rejects(
  db.exec(`insert into public.units (
    id_unit,jenis_unit,brand,modal_awal,total_modal,status,harga_listing,
    source_code,source_product_id,source_currency
  ) values ('RS-BAD-ZERO','Reseller','HP',0,0,'Delisted',1000000,'optimus-admin','bad-zero','IDR')`),
  /units_kind_finance_check|check constraint/i,
);
await assert.rejects(
  db.exec(`insert into public.units (
    id_unit,jenis_unit,brand,modal_awal,total_modal,status,harga_listing
  ) values ('RS-BAD-SOURCE','Reseller','HP',null,null,'Delisted',1000000)`),
  /units_reseller_source_check|check constraint/i,
);
await assert.rejects(
  db.exec(`insert into public.units (
    id_unit,jenis_unit,brand,modal_awal,total_modal,status,harga_listing,
    source_code,source_product_id,source_currency
  ) values ('RS-BAD-STATUS','Reseller','HP',null,null,'Ready',1000000,'optimus-admin','bad-status','IDR')`),
  /units_reseller_status_check|check constraint/i,
);
await assert.rejects(
  db.exec(`insert into public.units (
    id_unit,jenis_unit,brand,modal_awal,total_modal,status,harga_listing,
    source_code,source_product_id,source_currency,source_list_price,source_availability
  ) values (
    'RS-DUP','Reseller','HP',null,null,'Delisted',1000000,
    'optimus-admin','27917435627874111','IDR',1000000,'in stock'
  )`),
  /units_source_product_uidx|duplicate key|unique constraint/i,
);

// Only the sync flow may move Reseller lifecycle Listed <-> Delisted.
await assert.rejects(
  db.exec(`update public.units set status='Listed' where id_unit='RS-OPT-27917435627874111'`),
  /Reseller hanya dapat diubah oleh sinkronisasi katalog/i,
);

await db.close();
console.log("reseller unit schema contract passed");
