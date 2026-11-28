// F2 hardening behavioral regressions: real PGlite execution, no source grepping.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { canonicalUrl, createPhotoDb, expectReject, seedSet, setActor } from "./unit-photo-sets-harness.mjs";

const nonce = (char) => char.repeat(32);

// ---------------------------------------------------------------------------
// 1. Public catalog RPCs must exclude non-Listed and unknown units.
// ---------------------------------------------------------------------------
const catalogDb = new PGlite();
await catalogDb.exec(`
  create role anon;
  create role authenticated;
  create schema auth;
  create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  create function public.current_user_role() returns text language sql stable as $$ select 'owner'::text $$;
  create table public.app_settings (key text primary key, value text not null, updated_at timestamptz default now());
  create table public.units (
    id_unit text primary key, brand text not null, model text, spek_saat_ini text,
    kondisi_fisik text, kondisi_fungsi text, modal_awal numeric not null default 1,
    total_modal numeric not null default 1, harga_listing numeric, foto_url text[],
    status text not null, tanggal_masuk date not null, created_at timestamptz default now(),
    updated_at timestamptz not null default now()
  );
`);
await catalogDb.exec(await readFile(new URL("../migrations/202607130013_fase9_catalog.sql", import.meta.url), "utf8"));
await catalogDb.exec(await readFile(new URL("../migrations/202607160001_catalog_presentation_settings.sql", import.meta.url), "utf8"));
await catalogDb.exec(`
  insert into public.units(id_unit,brand,model,harga_listing,status,tanggal_masuk) values
    ('PUB-LISTED','Lenovo','Public',5000000,'Listed','2026-08-01'),
    ('PUB-READY','HP','Hidden',3000000,'Ready','2026-08-02'),
    ('PUB-SOLD','Acer','Sold',4000000,'Terjual','2026-08-03'),
    ('PUB-NOPRICE','Asus','NoPrice',null,'Listed','2026-08-04');
`);
await catalogDb.exec(await readFile(new URL("../migrations/202608220001_unit_photo_sets.sql", import.meta.url), "utf8"));
await catalogDb.exec(await readFile(new URL("../migrations/202608220004_photo_set_f2_hardening.sql", import.meta.url), "utf8"));
await catalogDb.exec(await readFile(new URL("../migrations/202608220003_catalog_selected_photo_sets.sql", import.meta.url), "utf8"));

assert.deepEqual(
  (await catalogDb.query("select id_unit from public.get_catalog_units() order by id_unit")).rows.map(({ id_unit }) => id_unit),
  ["PUB-LISTED"],
  "list RPC must expose only Listed units with a listing price",
);
for (const hidden of ["PUB-READY", "PUB-SOLD", "PUB-NOPRICE", "DOES-NOT-EXIST"]) {
  assert.equal(
    (await catalogDb.query("select * from public.get_catalog_unit($1)", [hidden])).rows.length,
    0,
    `${hidden} must yield zero rows from the public detail RPC`,
  );
}
assert.equal((await catalogDb.query("select * from public.get_catalog_unit('PUB-LISTED')")).rows.length, 1);
await catalogDb.close();

// ---------------------------------------------------------------------------
// 2. RPC-level canonical binding, MIME agreement, server-derived public_url.
// ---------------------------------------------------------------------------
const db = await createPhotoDb();
// Owner JWT claims stay in the session; `reset role` keeps them while restoring table DML rights,
// so seeding helpers and SECURITY DEFINER RPCs can both run from the same session.
await setActor(db, "owner");
await db.exec("reset role");
await db.exec("insert into public.units(id_unit,status) values ('U1','Ready'),('U2','Ready'),('D1','Ready'),('D2','Ready'),('D3','Ready'),('D4','Ready')");
const setOne = (await db.query("select id_set from public.create_unit_photo_set('U1')")).rows[0].id_set;
const setTwo = (await db.query("select id_set from public.create_unit_photo_set('U2')")).rows[0].id_set;

// Foreign / non-canonical paths are refused at issuance and at commit.
for (const badPath of [
  `U2/${setTwo}/1-${nonce("a")}.webp`,          // belongs to another unit and set
  `U1/${setTwo}/1-${nonce("a")}.webp`,          // foreign set under the right unit
  `U1/${setOne}/2-${nonce("a")}.webp`,          // position does not match the argument
  `U1/${setOne}/1-${nonce("A")}.webp`,          // nonce charset outside [0-9a-f]
  `U1/${setOne}/1-${"a".repeat(31)}.webp`,      // nonce shorter than the issued 16 random bytes
  `U1/${setOne}/1-${nonce("a")}.gif`,           // extension outside the allowed set
  `U1/${setOne}/1-${nonce("a")}xwebp`,          // dot replaced by an arbitrary character
  `../U1/${setOne}/1-${nonce("a")}.webp`,       // traversal prefix
]) {
  await expectReject(
    db.query("select public.issue_unit_photo_upload('U1',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [setOne, badPath]),
    /Canonical photo path is invalid|MIME type and extension/i,
  );
}

// Issuance normalizes surrounding whitespace, but commit compares the raw argument, so an
// untrimmed path can never be committed against an issued object.
await expectReject(
  db.query("select public.commit_unit_photo('U1',$1,1::smallint,$2,null,'image/webp',10,null)", [setOne, ` U1/${setOne}/1-${nonce("a")}.webp`]),
  /Canonical photo path is invalid/i,
);

// A legitimately issued object cannot be replayed against a different set/position/unit.
const boundPath = `U1/${setOne}/1-${nonce("a")}.webp`;
await db.query("select public.issue_unit_photo_upload('U1',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [setOne, boundPath]);
await expectReject(db.query("select public.commit_unit_photo('U2',$1,1::smallint,$2,$3,'image/webp',10,null)", [setTwo, boundPath, canonicalUrl(boundPath)]), /Canonical photo path is invalid/i);
await expectReject(db.query("select public.commit_unit_photo('U1',$1,2::smallint,$2,$3,'image/webp',10,null)", [setOne, boundPath, canonicalUrl(boundPath)]), /Canonical photo path is invalid/i);

// MIME/extension disagreement is refused even when the issuance itself was valid.
const pngPath = `U1/${setOne}/2-${nonce("b")}.png`;
await db.query("select public.issue_unit_photo_upload('U1',$1,2::smallint,$2,'image/png',clock_timestamp()+interval '1 hour')", [setOne, pngPath]);
await expectReject(db.query("select public.commit_unit_photo('U1',$1,2::smallint,$2,$3,'image/webp',10,null)", [setOne, pngPath, canonicalUrl(pngPath)]), /MIME type and extension do not agree/i);
await expectReject(db.query("select public.issue_unit_photo_upload('U1',$1,3::smallint,$2,'image/png',clock_timestamp()+interval '1 hour')", [setOne, `U1/${setOne}/3-${nonce("c")}.webp`]), /MIME type and extension do not agree/i);

// Attacker-supplied public_url is rejected; the stored URL is always derived server-side.
for (const forged of ["https://attacker.test/pwned.webp", `https://attacker.test/storage/v1/object/public/unit-photos/${boundPath}`, canonicalUrl(boundPath) + "?x=1"]) {
  await expectReject(db.query("select public.commit_unit_photo('U1',$1,1::smallint,$2,$3,'image/webp',10,null)", [setOne, boundPath, forged]), /Public URL must resolve to the canonical storage object/i);
}
const committed = (await db.query("select (public.commit_unit_photo('U1',$1,1::smallint,$2,null,'image/webp',10,null)).public_url public_url", [setOne, boundPath])).rows[0];
assert.equal(committed.public_url, canonicalUrl(boundPath), "public_url must be rebuilt from app_settings + storage path");
assert.equal(
  (await db.query("select public_url from public.unit_photos where storage_path=$1", [boundPath])).rows[0].public_url,
  canonicalUrl(boundPath),
);

// Replacement follows the same derivation and refuses a forged URL.
const replacePath = `U1/${setOne}/1-${nonce("d")}.webp`;
await db.query("select public.issue_unit_photo_upload('U1',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [setOne, replacePath]);
await expectReject(db.query("select public.replace_unit_photo('U1',$1,1::smallint,$2,'https://attacker.test/x.webp','image/webp',10,null)", [setOne, replacePath]), /Public URL must resolve to the canonical storage object/i);
assert.equal(
  (await db.query("select (public.replace_unit_photo('U1',$1,1::smallint,$2,null,'image/webp',10,null)).public_url public_url", [setOne, replacePath])).rows[0].public_url,
  canonicalUrl(replacePath),
);

// ---------------------------------------------------------------------------
// 3. id_unit is immutable after creation.
// ---------------------------------------------------------------------------
// An Admin/Owner session holds no direct DML on the table at all...
await setActor(db, "owner");
await expectReject(db.query("update public.unit_photo_sets set id_unit='U2' where id_set=$1", [setOne]), /permission denied/i);
// ...and even a table-owner session is stopped by the immutability guard.
await db.exec("reset role");
await expectReject(db.query("update public.unit_photo_sets set id_unit='U2' where id_set=$1", [setOne]), /unit cannot be reassigned/i);
assert.equal((await db.query("select id_unit from public.unit_photo_sets where id_set=$1", [setOne])).rows[0].id_unit, "U1");

// ---------------------------------------------------------------------------
// 4. Delete/select interleaving: no selected set may ever have its objects deleted.
// ---------------------------------------------------------------------------
const selectedState = async (unit) => (await db.query(`
  select coalesce(sum(case when s.is_selected then 1 else 0 end),0)::int selected_count,
         coalesce(sum(case when s.is_selected and s.deletion_pending then 1 else 0 end),0)::int selected_pending,
         coalesce(min(case when s.is_selected then (select count(*) from public.unit_photos p where p.id_set=s.id_set) end),0)::int selected_photos
  from public.unit_photo_sets s where s.id_unit=$1
`, [unit])).rows[0];

// 4a. delete-then-select: a set entering deletion can never be selected afterwards.
const doomed = await seedSet(db, "D1", 4, false, 1);
const spare = await seedSet(db, "D1", 4, false, 2);
const reserved = await db.query("select storage_path from public.begin_unit_photo_set_deletion('D1',$1)", [doomed]);
assert.equal(reserved.rows.length, 4, "reservation must hand back every object path exactly once");
await expectReject(db.query("select public.select_unit_photo_set('D1',$1)", [doomed]), /deletion is pending/i);
await expectReject(db.query("update public.unit_photo_sets set is_selected=true where id_set=$1", [doomed]), /deletion is pending/i);
await db.query("select public.delete_unit_photo_set('D1',$1)", [doomed]);
assert.equal((await db.query("select count(*)::int n from public.unit_photo_sets where id_set=$1", [doomed])).rows[0].n, 0);
assert.deepEqual(await selectedState("D1"), { selected_count: 0, selected_pending: 0, selected_photos: 0 });

// 4b. select-then-delete: a selected set can neither be reserved nor finalized.
await db.query("select public.select_unit_photo_set('D1',$1)", [spare]);
await expectReject(db.query("select public.begin_unit_photo_set_deletion('D1',$1)", [spare]), /Selected photo set cannot be deleted/i);
await expectReject(db.query("select public.delete_unit_photo_set('D1',$1)", [spare]), /deletion has not been reserved/i);
await expectReject(db.query("delete from public.unit_photos where id_set=$1", [spare]), /cannot be invalidated|selected/i);
assert.deepEqual(await selectedState("D1"), { selected_count: 1, selected_pending: 0, selected_photos: 4 });

// 4c. Finalization refuses to run when the reserved set became selected in between,
//     and is idempotent/retryable through a fresh reservation.
const flip = await seedSet(db, "D2", 4, false, 1);
await db.query("select public.begin_unit_photo_set_deletion('D2',$1)", [flip]);
await db.query("update public.unit_photo_sets set deletion_pending=false where id_set=$1", [flip]);
await db.query("update public.unit_photo_sets set is_selected=true where id_set=$1", [flip]);
await expectReject(db.query("select public.delete_unit_photo_set('D2',$1)", [flip]), /deletion has not been reserved/i);
assert.deepEqual(await selectedState("D2"), { selected_count: 1, selected_pending: 0, selected_photos: 4 });

// Retryable reservation: reserving twice is safe and still yields the same paths.
const retry = await seedSet(db, "D3", 4, false, 1);
const firstReserve = (await db.query("select storage_path from public.begin_unit_photo_set_deletion('D3',$1)", [retry])).rows;
const secondReserve = (await db.query("select storage_path from public.begin_unit_photo_set_deletion('D3',$1)", [retry])).rows;
assert.deepEqual(secondReserve, firstReserve, "reservation must be idempotent for retried cleanup");
await db.query("select public.delete_unit_photo_set('D3',$1)", [retry]);
await expectReject(db.query("select public.delete_unit_photo_set('D3',$1)", [retry]), /deletion has not been reserved/i);

// Commits and issuance are refused once deletion is pending, so no new object can be
// attached to a set whose Storage objects are already being removed.
const pendingSet = (await db.query("select id_set from public.create_unit_photo_set('D4')")).rows[0].id_set;
const pendingPath = `D4/${pendingSet}/1-${nonce("e")}.webp`;
await db.query("select public.issue_unit_photo_upload('D4',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [pendingSet, pendingPath]);
await db.query("select public.begin_unit_photo_set_deletion('D4',$1)", [pendingSet]);
await expectReject(db.query("select public.commit_unit_photo('D4',$1,1::smallint,$2,null,'image/webp',10,null)", [pendingSet, pendingPath]), /pending deletion/i);
await expectReject(db.query("select public.issue_unit_photo_upload('D4',$1,2::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [pendingSet, `D4/${pendingSet}/2-${nonce("f")}.webp`]), /pending deletion/i);

console.log("unit photo sets F2 hardening behavior passed");
await db.close();
