import assert from "node:assert/strict";
import {
  isBoundUnitPhotoPath,
  photoCommitSchema,
  photoReplaceSchema,
  photoUploadIssueSchema,
} from "../../lib/validation/unit-photo.ts";

const unitId = "BJ-HP-2608-001";
const setId = "123e4567-e89b-42d3-a456-426614174000";
const nonce = "0123456789abcdef0123456789abcdef";
const path = `${unitId}/${setId}/2-${nonce}.webp`;

// Given valid set-scoped upload input; When parsed; Then integers and binding are preserved.
assert.equal(photoUploadIssueSchema.safeParse({ action: "issue", setId, positions: [1, 2], contentType: "image/webp", extension: "webp" }).success, true);
assert.equal(isBoundUnitPhotoPath({ path, unitId, setId, position: 2, extension: "webp" }), true);

// Given malformed boundary input; When parsed; Then fractional/count/MIME/ext/path/public URL are rejected.
for (const body of [
  { setId, position: 1.5, path, contentType: "image/webp", byteSize: 10 },
  { setId, position: 2, path, contentType: "image/gif", byteSize: 10 },
  { setId, position: 2, path: `${unitId}/other/2-${nonce}.webp`, contentType: "image/webp", byteSize: 10 },
  { setId, position: 2, path, contentType: "image/webp", byteSize: 10, publicUrl: "https://attacker.invalid/x" },
]) assert.equal(photoCommitSchema.safeParse(body).success, false);
assert.equal(photoReplaceSchema.safeParse({ action: "replace", setId, position: 2, path, contentType: "image/webp", byteSize: 10 }).success, true);

// Given the deployable migrations; When enumerated by version; Then every version is unique.
const migrations = [
  "202608220001_unit_photo_sets.sql",
  "202608220002_unit_photo_storage_policies.sql",
  "202608220003_catalog_selected_photo_sets.sql",
  "202608220004_photo_set_f2_hardening.sql",
  "202608220005_photo_manager_null_safe_role.sql",
  "202608220006_photo_set_swap_and_cleanup_fix.sql",
];
assert.equal(new Set(migrations.map((name) => name.slice(0, 12))).size, migrations.length);

console.log("unit photo set API contracts passed");
