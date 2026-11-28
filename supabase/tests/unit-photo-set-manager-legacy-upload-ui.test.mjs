// Regression: the multi-set backend must retain the original fast uploader UX.
// Each set gets one native multiple-file picker + one full-width upload button;
// the four gallery thumbnails must not each render their own file input.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../../app/(dashboard)/units/[id]/photo-set-manager.tsx", import.meta.url), "utf8");

const fileInputs = source.match(/type="file"/g) ?? [];
assert.equal(fileInputs.length, 1, "PhotoSetManager source must define one multiple-file picker, not a picker per position plus another batch picker");
assert.match(source, /type="file"\s+multiple|multiple\s+accept=.*type="file"/, "the sole picker must accept multiple files");
assert.match(source, /Tambah foto \(\{remaining\} slot tersisa\)/, "draft sets must use the previous uploader label with remaining-slot count");
assert.match(source, /Ganti 4 foto sekaligus/, "a complete set must replace all four photos through the same batch uploader");
assert.match(source, /grid grid-cols-2 gap-3 sm:grid-cols-3/, "saved-photo gallery must retain the previous responsive preview layout");
assert.match(source, /w-full rounded-xl bg-\[#198929\].*Upload foto/s, "the previous full-width Upload foto action must be primary");
assert.doesNotMatch(source, /photo \? "Ganti foto" : "Tambah foto"/, "per-position upload controls must not return");
assert.doesNotMatch(source, /onUpload\(set, position/, "gallery thumbnails must not trigger one-by-one upload");

console.log("photo-set manager previous multiple-upload UI contract passed");
