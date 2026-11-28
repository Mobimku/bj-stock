import assert from "node:assert/strict";
import { applyPhotoMigration, createPhotoDb } from "./unit-photo-sets-harness.mjs";

const db = await createPhotoDb({ applyMigration: false });
const fixtures = [
  ["NULL", "Ready", null],
  ["EMPTY", "Ready", []],
  ["ONE", "Ready", ["one-1"]],
  ["TWO", "Ready", ["two-1", "two-2"]],
  ["THREE", "Ready", ["three-1", "three-2", "three-3"]],
  ["FOUR", "Ready", ["four-1", "four-2", "four-3", "four-4"]],
  ["LISTED-ONE", "Listed", ["listed-one-1"]],
  ["LISTED-TWO", "Listed", ["listed-two-1", "listed-two-2"]],
  ["LISTED-THREE", "Listed", ["listed-three-1", "listed-three-2", "listed-three-3"]],
];
for (const [id, status, photos] of fixtures) {
  await db.query("insert into public.units(id_unit,status,harga_listing,foto_url) values($1,$2,$3,$4)", [id, status, status === "Listed" ? 100 : null, photos]);
}

await applyPhotoMigration(db);
const normalized = await db.query(`
  select s.id_unit,s.is_selected,array_agg(p.public_url order by p.position) as urls
  from public.unit_photo_sets s join public.unit_photos p using(id_set)
  group by s.id_unit,s.is_selected order by s.id_unit
`);
for (const [id, , photos] of fixtures.filter(([, , photos]) => photos?.length)) {
  const row = normalized.rows.find(candidate => candidate.id_unit === id);
  assert.deepEqual(row.urls, photos, `${id} must preserve every URL in order`);
  assert.equal(row.is_selected, photos.length === 4, `${id} selection must derive from exact-four completeness`);
}
assert.equal((await db.query("select count(*)::int as n from public.unit_photo_sets where id_unit in ('NULL','EMPTY')")).rows[0].n, 0);
assert.deepEqual(
  (await db.query("select id_unit,photo_count from public.unit_photo_set_remediation order by id_unit")).rows,
  [
    { id_unit: "LISTED-ONE", photo_count: 1 },
    { id_unit: "LISTED-THREE", photo_count: 3 },
    { id_unit: "LISTED-TWO", photo_count: 2 },
  ],
);
assert.deepEqual(
  (await db.query("select id_unit,status,foto_url from public.units where status='Listed' order by id_unit")).rows,
  fixtures.filter(([, status]) => status === "Listed").map(([id, status, foto_url]) => ({ id_unit: id, status, foto_url })).sort((left, right) => left.id_unit.localeCompare(right.id_unit)),
);

await applyPhotoMigration(db);
assert.equal((await db.query("select count(*)::int as n from public.unit_photos")).rows[0].n, 16);
console.log("unit photo sets migration tests passed");
await db.close();
