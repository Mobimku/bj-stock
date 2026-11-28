import assert from "node:assert/strict";
const unitModulePath = "../../lib/validation/unit.ts";
const {
  buildUnitListRows,
  buildUnitPhotoSets,
  unitDetailSchema,
} = await import(unitModulePath);

const unitId = "BJ-TEST-2608-001";
const otherUnitId = "BJ-TEST-2608-002";
const baseUnit = {
  id_unit: unitId,
  brand: "ThinkPad",
  model: "T14",
  serial_number: null,
  spek_awal: null,
  spek_saat_ini: null,
  kondisi_fisik: "A",
  kondisi_fungsi: null,
  sumber_beli: null,
  modal_awal: 1,
  total_modal: 1,
  harga_listing: 2,
  status: "Listed",
  tanggal_masuk: "2026-08-22",
  qr_payload: unitId,
};
const baseListUnit = {
  id_unit: unitId,
  brand: "ThinkPad",
  model: "T14",
  status: "Listed",
  total_modal: 1,
  harga_listing: 2,
  tanggal_masuk: "2026-08-22",
  created_at: "2026-08-22T00:00:00Z",
};
const photo = (position: number, suffix: string) => ({
  id_photo: `00000000-0000-4000-8000-0000000000${suffix}`,
  id_set: "10000000-0000-4000-8000-000000000001",
  position,
  storage_path: `${unitId}/${suffix}.webp`,
  public_url: `https://example.test/${suffix}.webp`,
  content_type: "image/webp",
  byte_size: 10,
  checksum: null,
  created_at: "2026-08-22T00:00:00Z",
  updated_at: "2026-08-22T00:00:00Z",
});
const set = (photos: readonly ReturnType<typeof photo>[], overrides = {}) => ({
  id_set: "10000000-0000-4000-8000-000000000001",
  id_unit: unitId,
  display_ordinal: 1,
  is_selected: true,
  created_at: "2026-08-22T00:00:00Z",
  updated_at: "2026-08-22T00:00:00Z",
  unit_photos: photos,
  ...overrides,
});

// Given/When/Then: zero and incomplete sets parse with server-derived state.
assert.deepEqual(buildUnitPhotoSets(unitId, []), []);
const incomplete = buildUnitPhotoSets(unitId, [set([photo(1, "01")], { is_selected: false })]);
assert.equal(incomplete[0]?.photo_count, 1);
assert.equal(incomplete[0]?.is_complete, false);

// Given/When/Then: complete selected and multiple sets are deterministic.
const complete = set([photo(1, "01"), photo(2, "02"), photo(3, "03"), photo(4, "04")]);
const second = set([], {
  id_set: "20000000-0000-4000-8000-000000000002",
  display_ordinal: 2,
  is_selected: false,
});
const sets = buildUnitPhotoSets(unitId, [second, complete]);
assert.equal(sets[0]?.display_ordinal, 1);
assert.equal(sets[1]?.display_ordinal, 2);
assert.equal(sets[0]?.photos[0]?.position, 1);
assert.equal(sets[0]?.photos[1]?.position, 2);
assert.equal(sets[0]?.photos[2]?.position, 3);
assert.equal(sets[0]?.photos[3]?.position, 4);
assert.equal(sets[0]?.is_complete, true);
assert.equal(unitDetailSchema.parse({ ...baseUnit, photo_sets: sets }).photo_sets.length, 2);

// Given/When/Then: malformed ownership, order, ordinal, and relation fixtures are rejected.
assert.throws(() => buildUnitPhotoSets(unitId, [set([], { id_unit: otherUnitId })]));
// DB ordering is unreliable; buildUnitPhotoSets now normalizes by position before validating contiguity.
const swappedOrder = buildUnitPhotoSets(unitId, [set([photo(2, "02"), photo(1, "01")])]);
assert.equal(swappedOrder[0]?.photos[0]?.position, 1);
assert.equal(swappedOrder[0]?.photos[1]?.position, 2);
assert.throws(() => buildUnitPhotoSets(unitId, [set([photo(1, "01"), photo(1, "02")])]));
assert.throws(() => buildUnitPhotoSets(unitId, [set([photo(1, "01")], { id_set: "20000000-0000-4000-8000-000000000002" })]));
assert.throws(() => buildUnitPhotoSets(unitId, [set([], { display_ordinal: "not-a-number" })]));
assert.throws(() => buildUnitPhotoSets(unitId, [set([], { display_ordinal: 0 })]));
assert.throws(() => buildUnitPhotoSets(unitId, [set([], { unit_photos: null })]));
assert.equal(buildUnitPhotoSets(unitId, [set([], { display_ordinal: "3" })])[0]?.display_ordinal, 3);

// Given: selected and non-selected position-1 photos plus a grandfathered Listed unit.
const sentinel = "https://example.test/non-selected-sentinel.webp";
const listRows = buildUnitListRows(
  [baseListUnit, { ...baseListUnit, id_unit: otherUnitId }],
  [
    { id_unit: unitId, is_selected: false, position: 1, public_url: sentinel },
    { id_unit: unitId, is_selected: true, position: 1, public_url: "https://example.test/selected.webp" },
  ],
);

// When/Then: only selected position 1 is exposed; stale Listed has remediation without legacy fallback.
assert.equal(listRows[0]?.selected_photo_url, "https://example.test/selected.webp");
assert.equal(JSON.stringify(listRows).includes(sentinel), false);
assert.equal(listRows[1]?.selected_photo_url, null);
assert.equal(listRows[1]?.photo_remediation_required, true);
assert.throws(() => buildUnitListRows([baseListUnit], [
  { id_unit: unitId, is_selected: true, position: 1, public_url: "https://example.test/first.webp" },
  { id_unit: unitId, is_selected: true, position: 1, public_url: "https://example.test/duplicate.webp" },
]));
console.log(JSON.stringify({ sets, listRows }));
