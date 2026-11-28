import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../../", import.meta.url);
const catalogPage = await readFile(new URL("app/katalog/page.tsx", root), "utf8");
const detailPage = await readFile(new URL("app/katalog/[id_unit]/page.tsx", root), "utf8");
const detailClient = await readFile(new URL("app/katalog/[id_unit]/client.tsx", root), "utf8");

assert.match(catalogPage, /foto_url\?\.\[0\]/, "catalog cards must consume selected position 1");
assert.match(detailPage, /foto_url\?\.\[0\]/, "OG metadata must consume selected position 1");
assert.match(detailClient, /Foto belum tersedia/, "detail must expose the no-selection placeholder");
assert.match(catalogPage, /Foto belum tersedia/, "catalog card must expose the no-selection placeholder");
assert.match(detailPage, /slice\(0, 4\)/, "detail must cap public gallery at positions 1-4");
assert.match(detailClient, /photos\.slice\(0, 4\)/, "gallery must render only the four ordered selected URLs");
assert.match(detailClient, /publicPhotos\.length > 0 \?/, "gallery must render a placeholder when no selected set exists");
assert.doesNotMatch(detailPage, /unit\.foto_url\.filter/, "detail must not reconstruct a set from legacy metadata");

console.log("public selected photo-set rendering contract passed");
