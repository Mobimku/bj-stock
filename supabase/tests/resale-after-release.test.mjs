import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const historicalMigration = await readFile(
  new URL("../migrations/202607200001_fix_resale_constraint.sql", import.meta.url),
  "utf8",
);
const migration = await readFile(
  new URL("../migrations/202608080001_release_aware_resale.sql", import.meta.url),
  "utf8",
);
const db = new PGlite();
await db.exec(`
  create table public.sales (
    id_invoice text primary key,
    id_unit text not null,
    status text not null default 'Aktif'
  );
  create table public.returns (
    source_type text not null,
    source_id text not null,
    status text not null
  );
  create table public.warranty_replacements (
    id_invoice text not null,
    replacement_unit_id text not null,
    sequence_no integer not null
  );
  alter table public.sales add constraint sales_id_unit_key unique (id_unit);
  insert into public.sales (id_invoice, id_unit) values ('INV-OLD', 'UNIT-1');
`);
await db.exec(historicalMigration);

// The old partial index cannot distinguish a released physical owner.
await db.query("insert into public.returns values ('Sales', 'INV-OLD', 'Selesai')");
await assert.rejects(
  () => db.query("insert into public.sales (id_invoice, id_unit) values ('INV-RED', 'UNIT-1')"),
  /sales_id_unit_active_unique/,
);
await db.exec(migration);

// Given the historical sale is released by a completed return
// When the unit is sold again
// Then resale succeeds without mutating the historical invoice
await db.query("insert into public.sales (id_invoice, id_unit) values ('INV-NEW', 'UNIT-1')");
assert.deepEqual(
  (await db.query("select id_invoice, id_unit, status from public.sales order by id_invoice")).rows,
  [
    { id_invoice: "INV-NEW", id_unit: "UNIT-1", status: "Aktif" },
    { id_invoice: "INV-OLD", id_unit: "UNIT-1", status: "Aktif" },
  ],
);

// Given a replacement released the original physical unit while preserving the invoice
await db.query("insert into public.sales (id_invoice, id_unit) values ('INV-REPLACED', 'UNIT-2')");
await db.query("insert into public.warranty_replacements values ('INV-REPLACED', 'UNIT-3', 1)");
// When the original physical unit is sold again
// Then the historical replacement sale remains intact and resale succeeds
await db.query("insert into public.sales (id_invoice, id_unit) values ('INV-RESALE', 'UNIT-2')");
assert.deepEqual(
  (await db.query("select id_invoice, id_unit from public.sales where id_invoice in ('INV-REPLACED', 'INV-RESALE') order by id_invoice")).rows,
  [
    { id_invoice: "INV-REPLACED", id_unit: "UNIT-2" },
    { id_invoice: "INV-RESALE", id_unit: "UNIT-2" },
  ],
);

// Given an unreleased active sale still owns a physical unit
// When a second sale attempts to claim it
// Then the authoritative guard rejects the duplicate
await assert.rejects(
  () => db.query("insert into public.sales (id_invoice, id_unit) values ('INV-DUP', 'UNIT-3')"),
  /Unit sudah memiliki penjualan aktif/,
);

console.log("green: released physical units can be resold and active owners still block duplicates");
