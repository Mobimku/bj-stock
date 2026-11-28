// Regression: unit edit form must support judul (title) and modal_awal (initial capital).
// The edit-form.tsx must render fields for both, and the PATCH API must accept them.
// modal_awal changes are only allowed for active stock units (Masuk/QC/Ready/Listed),
// not for Terjual/Selesai/Delisted units.
// The result must be stored in the units table and reflected in finance.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const formUrl = new URL("../../app/(dashboard)/units/[id]/edit-form.tsx", import.meta.url);
const formSource = await readFile(formUrl, "utf8");
const routeUrl = new URL("../../app/api/units/[id]/route.ts", import.meta.url);
const routeSource = await readFile(routeUrl, "utf8");

// 1. EditForm must render a judul (title) field
assert.match(formSource, /judul|title/, "edit-form must have a judul/title field");
assert.match(formSource, /name=["']judul["']/, "edit-form must have input name='judul'");

// 2. EditForm must render a modal_awal (initial capital) field
assert.match(formSource, /modal_awal|harga beli|harga modal/i, "edit-form must have a modal_awal field");
assert.match(formSource, /name=["']modal_awal["']/, "edit-form must have input name='modal_awal'");

// 3. PATCH route's editSchema must accept judul and modal_awal
assert.match(routeSource, /judul/m, "PATCH editSchema must accept judul");
assert.match(routeSource, /modal_awal/m, "PATCH editSchema must accept modal_awal");

// 4. PATCH route must delegate modal_awal to the atomic RPC; the status guard
// (Terjual/Selesai/Delisted rejected) lives inside correct_unit_modal in the DB layer.
const migrationSource = await readFile(
  new URL("../migrations/202608300001_unit_judul_modal_correction.sql", import.meta.url),
  "utf8",
);
assert.match(routeSource, /correct_unit_modal/, "PATCH must route modal_awal through correct_unit_modal RPC");
assert.match(migrationSource, /Terjual.*Selesai.*Delisted/s, "RPC must reject final-status units");
assert.match(migrationSource, /edit_unit_modal/, "RPC must write edit_unit_modal audit log");

console.log("unit edit form judul + modal_awal contract passed");