import assert from "node:assert/strict";
const unitModulePath = "../../lib/validation/unit.ts";
const {
  unitDetailSchema,
  unitListSchema,
} = await import(unitModulePath);

const legacyUrl = "https://example.test/legacy.webp";

// Given: the current internal read-model payload still carries units.foto_url.
const legacyListPayload = [{
  id_unit: "BJ-OLD-2608-001",
  brand: "Legacy",
  model: null,
  status: "Listed",
  total_modal: 1,
  harga_listing: 2,
  foto_url: [legacyUrl],
  tanggal_masuk: "2026-08-22",
  created_at: "2026-08-22T00:00:00Z",
}];

// When/Then: the strict canonical list boundary rejects the legacy-only payload.
assert.equal(unitListSchema.safeParse(legacyListPayload).success, false);

const legacyDetailPayload = {
  ...legacyListPayload[0],
  serial_number: null,
  spek_awal: null,
  spek_saat_ini: null,
  kondisi_fisik: null,
  kondisi_fungsi: null,
  sumber_beli: null,
  modal_awal: 1,
  qr_payload: null,
};

assert.equal(unitDetailSchema.safeParse(legacyDetailPayload).success, false);
console.log(JSON.stringify({ legacyListRejected: true, legacyDetailRejected: true }));
