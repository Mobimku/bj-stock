import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildUnitListRows } from "../../lib/validation/unit.ts";

const pageUrl = new URL("../../app/(dashboard)/units/page.tsx", import.meta.url);
const pageSource = await readFile(pageUrl, "utf8");
const validationSource = await readFile(new URL("../../lib/validation/unit.ts", import.meta.url), "utf8");
const dashboardSource = await readFile(new URL("../../app/(dashboard)/dashboard/page.tsx", import.meta.url), "utf8");

// --- Canonical status contract: mixed ordinary, reserved, and delisted rows remain parseable ---
const mixedRows = ["Masuk", "Dipesan", "Delisted"].map((status, index) => ({
  id_unit: `BJ-TEST-2608-00${index + 1}`,
  brand: "Lenovo",
  model: "ThinkPad",
  status,
  total_modal: 1000000,
  harga_listing: null,
  tanggal_masuk: "2026-08-01",
  created_at: "2026-08-01T00:00:00.000Z",
}));
const parsedRows = buildUnitListRows(mixedRows, []);
assert.deepEqual(parsedRows.map((row) => row.status), ["Masuk", "Dipesan", "Delisted"]);
for (const status of ["Masuk", "QC", "Ready", "Listed", "Dipesan", "Terjual", "Selesai", "Delisted"]) {
  assert.match(validationSource, new RegExp(`\\"${status}\\"`), `unit validation must accept ${status}`);
}
assert.match(pageSource, /Dipesan/);
assert.match(pageSource, /Delisted/);
assert.match(pageSource, /Dipesan: "bg-orange-100 text-orange-800"/);
assert.match(pageSource, /Delisted: "bg-red-100 text-red-800"/);
assert.match(dashboardSource, /Dipesan:/);
assert.match(dashboardSource, /Delisted:/);
assert.match(pageSource, /Tanggal masuk/);
assert.doesNotMatch(pageSource, />Masuk \{formatDate\(unit\.tanggal_masuk\)\}</);

// --- Select fields: approved listing contract must be fetched ---
for (const field of ["harga_listing", "created_at"]) {
  assert.match(pageSource, new RegExp(`\\b${field}\\b`), `units page must select ${field}`);
}
assert.match(pageSource, /unit_photo_sets/);
assert.match(pageSource, /selected_photo_url/);
assert.doesNotMatch(pageSource, /\bfoto_url\b/);

// --- Sort values owned by the results toolbar ---
for (const sort of ["newest", "oldest", "price_asc", "price_desc", "az"]) {
  assert.match(pageSource, new RegExp(`["'\` ]${sort}\\b`), `units page must support sort=${sort}`);
}

// --- View values: card and list ---
for (const view of ["card", "list"]) {
  assert.match(pageSource, new RegExp(`["'\` ]${view}\\b`), `units page must support view=${view}`);
}

// --- Defaults: newest + card, nullsLast for both price directions ---
assert.match(pageSource, /nullsFirst:\s*false/, "price sort must set nullsFirst: false");
assert.match(pageSource, /price_asc[\s\S]{0,400}nullsFirst:\s*false/, "price_asc must set nullsFirst: false");
assert.match(pageSource, /price_desc[\s\S]{0,400}nullsFirst:\s*false/, "price_desc must set nullsFirst: false");

// --- Deterministic tie breakers ---
assert.match(pageSource, /order\(["']created_at["'],\s*\{[^}]*ascending:\s*false/);
assert.match(pageSource, /order\(["']id_unit["']/);

// --- next/image and 4:3 media frame ---
assert.match(pageSource, /next\/image/);
assert.match(pageSource, /aspect-[ ]*\[?4\s*\/\s*3\]?/);

// --- 72x54 list footprint ---
assert.match(pageSource, /72x54|72px|w-\[72px\]|h-\[54px\]/);

// --- Visible Indonesian labels ---
for (const label of ["Harga Listing", "Total Modal", "Belum diatur"]) {
  assert.match(pageSource, new RegExp(label), `units page must show label "${label}"`);
}

// --- Form/control names ---
for (const name of ["brand", "status", "sort", "view"]) {
  assert.match(pageSource, new RegExp(`name=["']${name}["']`), `units page must have control name="${name}"`);
}

// --- Direct Reset to /units ---
assert.match(pageSource, /href=["']\/units["']/);

// --- Meaningful image alt composition ---
assert.match(pageSource, /alt=/);
assert.match(pageSource, /alt=\{[^}]*(brand|model|id_unit)[^}]*\}/);

// --- Absence assertions: server component, no client storage, no margin calc, no public catalog import ---
assert.doesNotMatch(pageSource, /localStorage/);
assert.doesNotMatch(pageSource, /"use client"/);
assert.doesNotMatch(pageSource, /total_modal\s*[-+*/]/);
assert.doesNotMatch(pageSource, /from\s+["']@\/app\/katalog/);

console.log("unit listing presentation source contracts passed");
