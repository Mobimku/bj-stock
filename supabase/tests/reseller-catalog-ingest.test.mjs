// Reseller catalog snapshot ingest contract.
// Depends on the full migration chain including the append block with
// ingest_reseller_catalog_snapshot / finalize_reseller_catalog_run.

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
    ('11111111-1111-4111-8111-111111111111', 'teknisi@bjstock.test'),
    ('33333333-3333-4333-8333-333333333333', 'service@bjstock.test');
`);

for (const file of migrationFiles) {
  const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8");
  await db.exec(sql);
}

const ADMIN = `select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","app_metadata":{"role":"admin"}}', false);`;
const SERVICE = `select set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","app_metadata":{"role":"service_role"}}', false);`;

const items = JSON.stringify([
  {
    source_product_id: "11112222333344441",
    retailer_id: "OC9001",
    name: "OC9001 Test Brand A",
    brand: "Test",
    model: "Brand A",
    description: "Spec A",
    currency: "IDR",
    list_price: 3200000,
    sale_price: 2800000,
    availability: "in stock",
  },
  {
    source_product_id: "55556666777788882",
    retailer_id: "OC9002",
    name: "OC9002 Test Brand B",
    brand: "Test",
    model: "Brand B",
    description: "Spec B",
    currency: "IDR",
    list_price: 4000000,
    sale_price: null,
    availability: "in stock",
  },
]);

// 1. Non-service role is rejected before anything happens.
await db.exec(ADMIN);
await assert.rejects(
  db.query(`select public.ingest_reseller_catalog_snapshot(gen_random_uuid(),'optimus-admin',$1::jsonb,'deadbeef')`, [items]),
  /service role/i,
);
await assert.rejects(
  db.query(`select public.set_reseller_visibility('11112222333344441','Listed')`),
  /service role/i,
);

// 2. Service-role ingest creates Reseller rows with exact effective prices.
await db.exec(SERVICE);
const run1 = genRandom();
const result1 = (await db.query(`select public.ingest_reseller_catalog_snapshot($1,'optimus-admin',$2::jsonb,'snapsha1') as r`, [run1, items])).rows[0].r;
assert.equal(result1.created, 2);
assert.equal(result1.updated, 0);
assert.equal(result1.total, 2);

const rowA = (await db.query(`select * from public.units where source_product_id='11112222333344441'`)).rows[0];
assert.equal(rowA.jenis_unit, "Reseller");
assert.equal(rowA.status, "Delisted"); // media step owns first visibility
assert.equal(rowA.brand, "Test");
assert.equal(rowA.model, "Brand A");
assert.equal(rowA.judul, "Test Brand A");
assert.equal(Number(rowA.harga_listing), 2800000); // promo wins
assert.equal(rowA.modal_awal, null);
assert.equal(rowA.total_modal, null);
assert.equal(rowA.qr_payload, null);
const rowB = (await db.query(`select * from public.units where source_product_id='55556666777788882'`)).rows[0];
assert.equal(rowB.jenis_unit, "Reseller");
assert.equal(Number(rowB.harga_listing), 4000000);
assert.equal(rowB.status, "Delisted");

const run1Row = (await db.query(`select status, item_count, created_count, snapshot_sha256 from public.supplier_catalog_sync_runs where id_run=$1`, [run1])).rows[0];
assert.equal(run1Row.status, "succeeded");
assert.equal(run1Row.item_count, 2);
assert.equal(run1Row.created_count, 2);
assert.equal(run1Row.snapshot_sha256, "snapsha1");

// 3. Finance untouched by ingest.
assert.equal(
  (await db.query(`select count(*)::int as c from public.finance_transactions where source_id like 'RS-OPT-%'`)).rows[0].c,
  0,
);

// Simulate successful media readiness, then prove re-ingest preserves visibility.
await db.query(`select public.set_reseller_visibility('11112222333344441','Listed')`);
await db.query(`select public.set_reseller_visibility('55556666777788882','Listed')`);

// 4. Re-ingesting identical snapshot creates 0, remains unique, and stays Listed.
await db.exec(ADMIN); // prove re-auth switching still allows only service path next
await db.exec(SERVICE);
const run2 = genRandom();
const result2 = (await db.query(`select public.ingest_reseller_catalog_snapshot($1,'optimus-admin',$2::jsonb,'snapsha1') as r`, [run2, items])).rows[0].r;
assert.equal(result2.created, 0);
assert.equal(result2.updated, 2);
assert.equal((await db.query(`select count(*)::int as c from public.units where jenis_unit='Reseller'`)).rows[0].c, 2);
assert.equal((await db.query(`select count(*)::int as c from public.units where jenis_unit='Reseller' and status='Listed'`)).rows[0].c, 2);

// 5. Price change updates exactly one row, keeping others untouched.
const priceChange = JSON.parse(items);
priceChange[0].sale_price = 2600000;
const run3 = genRandom();
const result3 = (await db.query(`select public.ingest_reseller_catalog_snapshot($1,'optimus-admin',$2::jsonb,'snapsha2') as r`, [run3, JSON.stringify(priceChange)])).rows[0].r;
assert.equal(result3.updated, 2);
const priceRow = (await db.query(`select harga_listing from public.units where source_product_id='11112222333344441'`)).rows[0];
assert.equal(Number(priceRow.harga_listing), 2600000);
const unchanged = (await db.query(`select harga_listing from public.units where source_product_id='55556666777788882'`)).rows[0];
assert.equal(Number(unchanged.harga_listing), 4000000);

// 6. finalize with empty missing ids does nothing (no delist).
const run4 = genRandom();
await db.query(`insert into public.supplier_catalog_sync_runs(id_run,source_code,started_at,status) values ($1,'optimus-admin',now(),'running')`, [run4]);
const fin1 = (await db.query(`select public.finalize_reseller_catalog_run($1, '{}'::text[], 'snapsha2', true) as r`, [run4])).rows[0].r;
assert.equal(fin1.delisted, 0);
assert.equal((await db.query(`select status from public.supplier_catalog_sync_runs where id_run=$1`, [run4])).rows[0].status, "succeeded");
assert.equal((await db.query(`select count(*)::int as c from public.units where jenis_unit='Reseller' and status='Delisted'`)).rows[0].c, 0);

// 7. finalize with complete=true and one missing id delists exactly that row (sync-only transition).
const run5 = genRandom();
await db.query(`insert into public.supplier_catalog_sync_runs(id_run,source_code,started_at,status) values ($1,'optimus-admin',now(),'running')`, [run5]);
const fin2 = (await db.query(`select public.finalize_reseller_catalog_run($1, ARRAY['55556666777788882']::text[], 'snapsha2', true) as r`, [run5])).rows[0].r;
assert.equal(fin2.delisted, 1);
const delisted = (await db.query(`select status from public.units where source_product_id='55556666777788882'`)).rows[0];
assert.equal(delisted.status, "Delisted");
assert.equal((await db.query(`select status from public.units where source_product_id='11112222333344441'`)).rows[0].status, "Listed");

// 8. finalize with complete=false never delists.
await db.exec(`select public.set_reseller_visibility('55556666777788882','Listed')`);
const run6 = genRandom();
await db.query(`insert into public.supplier_catalog_sync_runs(id_run,source_code,started_at,status) values ($1,'optimus-admin',now(),'running')`, [run6]);
const fin3 = (await db.query(`select public.finalize_reseller_catalog_run($1, ARRAY['55556666777788882']::text[], 'snapsha2', false) as r`, [run6])).rows[0].r;
assert.equal(fin3.delisted, 0);
assert.equal((await db.query(`select status from public.units where source_product_id='55556666777788882'`)).rows[0].status, "Listed");

// 9. out-of-stock item ingests as Delisted.
const oos = JSON.stringify([
  {
    source_product_id: "99990000111122223",
    retailer_id: "OC9003",
    name: "OC9003 Sold Out Item",
    brand: "Sold",
    model: "Out Item",
    description: "Spec C",
    currency: "IDR",
    list_price: 2000000,
    sale_price: null,
    availability: "out of stock",
  },
]);
const run7 = genRandom();
const result7 = (await db.query(`select public.ingest_reseller_catalog_snapshot($1,'optimus-admin',$2::jsonb,'snapsha3') as r`, [run7, oos])).rows[0].r;
assert.equal(result7.created, 1);
const oosRow = (await db.query(`select status from public.units where source_product_id='99990000111122223'`)).rows[0];
assert.equal(oosRow.status, "Delisted");

// Public catalog RPCs never expose the internal Optimus OC retailer marker.
assert.equal(rowA.source_retailer_id, "OC9001");
const publicRow = (await db.query(`select * from public.get_catalog_units() limit 1`)).rows[0];
assert.ok(publicRow);
assert.equal(Object.hasOwn(publicRow, "source_retailer_id"), false);
assert.equal(Object.hasOwn(publicRow, "source_last_seen_at"), false);

// 10. Invalid item shape is rejected atomically.
await assert.rejects(
  db.query(`select public.ingest_reseller_catalog_snapshot(gen_random_uuid(),'optimus-admin',$1::jsonb,'bad')`, [
    JSON.stringify([{ source_product_id: "not-numeric", name: "Bad", list_price: 1000, availability: "in stock" }]),
  ]),
  /source product id|angka|numeric/i,
);

import crypto from "node:crypto";

function genRandom() {
  return crypto.randomUUID();
}

// 11. finalize by non-service role is rejected.
await db.exec(ADMIN);
await assert.rejects(
  db.query(`select public.finalize_reseller_catalog_run(gen_random_uuid(), '{}'::text[], 'x', true)`),
  /service role/i,
);

await db.close();
console.log("reseller catalog ingest contract passed");
