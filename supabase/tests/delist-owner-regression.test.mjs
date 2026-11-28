import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
await db.exec(`
  create schema auth;
  create role authenticated;
  create function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
  $$;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(auth.jwt() ->> 'sub', '')::uuid
  $$;
  create function public.current_user_role() returns text language sql stable as $$
    select auth.jwt() -> 'app_metadata' ->> 'role'
  $$;
  create function public.require_admin_or_owner() returns void
  language plpgsql security definer set search_path = '' as $$
  begin
    if coalesce(public.current_user_role(), '') not in ('admin','owner') then
      raise exception 'Aksi ini hanya dapat dilakukan oleh admin atau owner';
    end if;
  end;
  $$;
  create table public.units (
    id_unit text primary key,
    status text not null,
    delist_jenis text,
    delist_alasan text,
    delist_tanggal date,
    updated_at timestamptz not null default now()
  );
  create table public.service_orders (
    id_servis text primary key,
    id_unit text references public.units(id_unit),
    status text not null
  );
  create table public.upgrade_log (
    id_log uuid primary key default gen_random_uuid(),
    id_unit text references public.units(id_unit)
  );
  create table public.finance_transactions (
    id_transaksi uuid primary key default gen_random_uuid(),
    arah text not null,
    kategori text not null,
    id_account uuid,
    jumlah numeric not null,
    source_module text not null,
    source_type text,
    source_id text,
    catatan text,
    is_reversal boolean not null default false,
    reversal_of uuid references public.finance_transactions(id_transaksi)
  );
  create function public.enforce_unit_status_transition() returns trigger
  language plpgsql set search_path = '' as $$
  begin
    if new.status = old.status
      or (old.status in ('Ready','Listed') and new.status = 'Delisted'
        and current_setting('app.delist_flow', true) = 'on') then
      new.updated_at := now();
      return new;
    end if;
    raise exception 'Transisi status unit dari % ke % tidak diizinkan', old.status, new.status;
  end;
  $$;
  create trigger enforce_unit_status_transition before update of status on public.units
  for each row execute function public.enforce_unit_status_transition();

  -- Current broken final state from the owner patch.
  create function public.delist_unit(p_id_unit text, p_jenis text, p_alasan text)
  returns public.units language plpgsql security definer set search_path = '' as $$
  declare unit_record public.units;
  begin
    if public.current_user_role() not in ('admin','owner') then
      raise exception 'Hanya admin dan owner yang dapat delist unit';
    end if;
    update public.units set status = 'Selesai' where id_unit = p_id_unit
    returning * into unit_record;
    return unit_record;
  end;
  $$;
  revoke all on function public.delist_unit(text,text,text) from public;
  grant execute on function public.delist_unit(text,text,text) to authenticated;
  grant select, update on public.units to authenticated;
  grant select on public.finance_transactions to authenticated;

  -- Given: owner, role, transition, active-service, and finance fixtures.
  insert into public.units (id_unit,status) values
    ('UNIT-OWNER','Listed'), ('UNIT-TECH','Ready'), ('UNIT-DIRECT','Listed'),
    ('UNIT-SERVICE-RECEIVED','Ready'), ('UNIT-SERVICE-DIAGNOSIS','Ready'),
    ('UNIT-SERVICE-WORK','Ready'), ('UNIT-FINANCE','Ready');
  insert into public.service_orders (id_servis,id_unit,status) values
    ('SVC-RECEIVED','UNIT-SERVICE-RECEIVED','Diterima'),
    ('SVC-DIAGNOSIS','UNIT-SERVICE-DIAGNOSIS','Diagnosa'),
    ('SVC-WORK','UNIT-SERVICE-WORK','Dikerjakan');
  insert into public.finance_transactions (
    id_transaksi, arah, kategori, id_account, jumlah,
    source_module, source_type, source_id, catatan
  ) values
    ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','Keluar','Pembelian Unit',null,2000000,
      'Stock','unit_purchase','UNIT-FINANCE','Original unit purchase'),
    ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','Keluar','Biaya Upgrade Eksternal',null,300000,
      'Stock','unit_upgrade','UNIT-FINANCE','Original external upgrade');
  insert into public.finance_transactions (
    id_transaksi, arah, kategori, id_account, jumlah,
    source_module, source_type, source_id, catatan, is_reversal, reversal_of
  ) values (
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc','Masuk','Biaya Upgrade Eksternal',null,300000,
    'Stock','unit_upgrade','UNIT-FINANCE','Existing reversal',true,
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  );
  create role app_user;
  grant authenticated to app_user;
  set role app_user;
`);

if (!process.argv.includes("--without-fix")) {
  await db.exec("reset role");
  await db.exec(await readFile(new URL("../migrations/202608050001_restore_delist_unit.sql", import.meta.url), "utf8"));
  await db.exec("set role app_user");
}

await db.query("select set_config('request.jwt.claims', $1, false)", [
  JSON.stringify({ sub: "11111111-1111-4111-8111-111111111111", app_metadata: { role: "owner" } }),
]);
const ownerResult = await db.query(`
  select status, delist_jenis, delist_alasan
  from public.delist_unit(
    p_id_unit => 'UNIT-OWNER', p_alasan => 'Retur tanpa servis aktif', p_jenis => 'rusak'
  )
`);
assert.deepEqual(ownerResult.rows[0], {
  status: "Delisted",
  delist_jenis: "rusak",
  delist_alasan: "Retur tanpa servis aktif",
});

// Given: each non-final service status and no finance rows for those units.
for (const unitId of ["UNIT-SERVICE-RECEIVED", "UNIT-SERVICE-DIAGNOSIS", "UNIT-SERVICE-WORK"]) {
  // When: owner attempts to delist a unit with an active service.
  await assert.rejects(
    () => db.query("select public.delist_unit($1, 'Servis masih aktif', 'retur_supplier')", [unitId]),
    /service order aktif/i,
  );
}
// Then: all blocked units and their finance state remain unchanged.
const blockedState = await db.query(`
  select id_unit, status, delist_jenis, delist_alasan, delist_tanggal
  from public.units where id_unit like 'UNIT-SERVICE-%' order by id_unit
`);
assert.deepEqual(blockedState.rows, [
  { id_unit: "UNIT-SERVICE-DIAGNOSIS", status: "Ready", delist_jenis: null, delist_alasan: null, delist_tanggal: null },
  { id_unit: "UNIT-SERVICE-RECEIVED", status: "Ready", delist_jenis: null, delist_alasan: null, delist_tanggal: null },
  { id_unit: "UNIT-SERVICE-WORK", status: "Ready", delist_jenis: null, delist_alasan: null, delist_tanggal: null },
]);
const blockedFinance = await db.query(`
  select count(*)::integer as count from public.finance_transactions
  where source_id like 'UNIT-SERVICE-%'
`);
assert.equal(blockedFinance.rows[0].count, 0);

// Given: two original Stock rows, one of which already has a reversal.
// When: owner delists the unit as retur_supplier.
await db.query("select public.delist_unit('UNIT-FINANCE', 'Supplier refunded unit', 'retur_supplier')");
// Then: originals remain, only the unreversed original gains one opposite linked reversal.
const originalRows = await db.query(`
  select id_transaksi, arah, kategori, jumlah::integer as jumlah
  from public.finance_transactions
  where source_id = 'UNIT-FINANCE' and is_reversal = false
  order by id_transaksi
`);
assert.deepEqual(originalRows.rows, [
  {
    id_transaksi: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    arah: "Keluar",
    kategori: "Pembelian Unit",
    jumlah: 2000000,
  },
  {
    id_transaksi: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    arah: "Keluar",
    kategori: "Biaya Upgrade Eksternal",
    jumlah: 300000,
  },
]);
const reversalRows = await db.query(`
  select arah, kategori, jumlah::integer as jumlah, reversal_of
  from public.finance_transactions
  where source_id = 'UNIT-FINANCE' and is_reversal = true
  order by reversal_of
`);
assert.deepEqual(reversalRows.rows, [
  {
    arah: "Masuk",
    kategori: "Pembelian Unit",
    jumlah: 2000000,
    reversal_of: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  },
  {
    arah: "Masuk",
    kategori: "Biaya Upgrade Eksternal",
    jumlah: 300000,
    reversal_of: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  },
]);

await db.query("select set_config('request.jwt.claims', $1, false)", [
  JSON.stringify({ sub: "22222222-2222-4222-8222-222222222222", app_metadata: { role: "teknisi" } }),
]);
await assert.rejects(
  () => db.query("select public.delist_unit('UNIT-TECH', 'Tidak berwenang', 'rusak')"),
  /admin atau owner/i,
);
await assert.rejects(
  () => db.query("update public.units set status = 'Delisted' where id_unit = 'UNIT-DIRECT'"),
  /tidak diizinkan/i,
);

await db.close();
console.log("owner delist regression contract OK");
