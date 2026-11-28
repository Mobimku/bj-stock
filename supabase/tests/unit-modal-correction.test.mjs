// Regression: correct_unit_modal RPC + judul column contract.
// - Admin can correct modal_awal on active stock units; total_modal recalculates
//   from upgrade_log; finance gets one corrective entry; audit row written.
// - Teknisi is rejected; final-status units (Terjual/Selesai/Delisted) rejected.
// - judul column persists via plain update and is exposed by catalog RPCs.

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
const TEKNISI_CLAIMS = `select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","email":"teknisi@bjstock.test","app_metadata":{"role":"teknisi"}}', false);`;

await db.exec(ADMIN_CLAIMS);

// Seed one active unit + one service upgrade (+500k) + one sold unit.
await db.exec(`
  insert into public.units (id_unit, brand, model, spek_awal, modal_awal, total_modal, status, tanggal_masuk)
  values ('BJ-EDIT-2608-001', 'Lenovo', 'IdeaPad', 'RAM 8 GB', 3000000, 3000000, 'Masuk', '2026-08-01');
  insert into public.upgrade_log (id_unit, jenis, biaya, tanggal, catatan)
  values ('BJ-EDIT-2608-001', 'service', 500000, '2026-08-02', 'Service keyboard');
  update public.units set total_modal = modal_awal + 500000 where id_unit = 'BJ-EDIT-2608-001';
  update public.units set harga_listing = 5000000 where id_unit = 'BJ-EDIT-2608-001';
  update public.units set status = 'QC' where id_unit = 'BJ-EDIT-2608-001';
  update public.units set status = 'Ready' where id_unit = 'BJ-EDIT-2608-001';
  -- Listed requires one complete selected photo set (positions 1–4).
  insert into public.unit_photo_sets (id_unit, is_selected)
  values ('BJ-EDIT-2608-001', true);
  insert into public.unit_photos (id_set, position, storage_path, public_url)
  select s.id_set, p.position,
         'units/BJ-EDIT-2608-001/' || s.id_set || '/' || p.position || '.webp',
         'https://catalog.test/BJ-EDIT-2608-001/' || p.position || '.webp'
  from public.unit_photo_sets s
  cross join (values (1), (2), (3), (4)) as p(position)
  where s.id_unit = 'BJ-EDIT-2608-001';
  update public.units set status = 'Listed' where id_unit = 'BJ-EDIT-2608-001';
  insert into public.units (id_unit, brand, model, modal_awal, total_modal, status, tanggal_masuk)
  values ('BJ-EDIT-2608-SOLD', 'Acer', 'Aspire', 1000000, 1000000, 'Terjual', '2026-08-01');
`);

const financeCountBefore = (await db.query(`select count(*)::int as c from public.finance_transactions where source_module = 'Stock' and source_id = 'BJ-EDIT-2608-001'`)).rows[0].c;

// 1. Admin corrects modal upward: 3.000.000 → 3.500.000
const corrected = await db.query(`select * from public.correct_unit_modal('BJ-EDIT-2608-001', 3500000)`);
assert.equal(Number(corrected.rows[0].modal_awal), 3500000);
assert.equal(Number(corrected.rows[0].total_modal), 4000000); // 3.5jt + 500k upgrade

// Finance correction: one new Keluar entry of 500k with koreksi catatan.
const financeAfter = await db.query(`
  select arah, jumlah, kategori, catatan from public.finance_transactions
  where source_module = 'Stock' and source_id = 'BJ-EDIT-2608-001'
    and source_event_key like 'unit-modal-correct:%'
`);
assert.equal(financeAfter.rows.length, 1);
assert.equal(financeAfter.rows[0].arah, "Keluar");
assert.equal(Number(financeAfter.rows[0].jumlah), 500000);
assert.match(financeAfter.rows[0].catatan, /Koreksi modal unit/);

// Audit row written.
const audit = await db.query(`select aksi, target, detail from public.admin_actions_log where aksi = 'edit_unit_modal' and target = 'BJ-EDIT-2608-001'`);
assert.equal(audit.rows.length, 1);
assert.equal(Number(audit.rows[0].detail.before), 3000000);
assert.equal(Number(audit.rows[0].detail.after), 3500000);

// 2. No-op correction returns row without new finance entries.
const noop = await db.query(`select modal_awal from public.correct_unit_modal('BJ-EDIT-2608-001', 3500000)`);
assert.equal(Number(noop.rows[0].modal_awal), 3500000);
const noopFinance = (await db.query(`select count(*)::int as c from public.finance_transactions where source_event_key like 'unit-modal-correct:%'`)).rows[0].c;
assert.equal(noopFinance, 1);

// 3. Teknisi is rejected.
await db.exec(TEKNISI_CLAIMS);
await assert.rejects(
  db.query(`select * from public.correct_unit_modal('BJ-EDIT-2608-001', 4000000)`),
  /Hanya admin dan owner/,
);

// 4. Final-status unit rejected.
await db.exec(ADMIN_CLAIMS);
await assert.rejects(
  db.query(`select * from public.correct_unit_modal('BJ-EDIT-2608-SOLD', 1500000)`),
  /sudah final/,
);

// 5. judul column persists and is exposed by catalog RPCs.
await db.exec(`update public.units set judul = 'Lenovo IdeaPad Slim 3 Bekas Mulus' where id_unit = 'BJ-EDIT-2608-001'`);
const judulRow = (await db.query(`select judul from public.units where id_unit = 'BJ-EDIT-2608-001'`)).rows[0];
assert.equal(judulRow.judul, "Lenovo IdeaPad Slim 3 Bekas Mulus");

await db.exec(`update public.units set harga_listing = 5000000 where id_unit = 'BJ-EDIT-2608-001'`);
const catalogDetail = await db.query(`select judul, brand, model from public.get_catalog_unit('BJ-EDIT-2608-001')`);
assert.equal(catalogDetail.rows.length, 1);
assert.equal(catalogDetail.rows[0].judul, "Lenovo IdeaPad Slim 3 Bekas Mulus");
const catalogList = await db.query(`select judul from public.get_catalog_units()`);
assert.ok(catalogList.rows.some((r) => r.judul === "Lenovo IdeaPad Slim 3 Bekas Mulus"));

// 6. Correcting modal downward records Masuk entry.
const down = await db.query(`select * from public.correct_unit_modal('BJ-EDIT-2608-001', 2500000)`);
assert.equal(Number(down.rows[0].modal_awal), 2500000);
const downFinance = await db.query(`select arah, jumlah from public.finance_transactions where source_event_key like 'unit-modal-correct:%' order by created_at desc limit 1`);
assert.equal(downFinance.rows[0].arah, "Masuk");
assert.equal(Number(downFinance.rows[0].jumlah), 1000000);

await db.close();
console.log("correct_unit_modal + judul contract passed");
