// Regression tests for migration 202608220006 (B2 swap-while-Listed + B3 cleanup ordering).
// Real PGlite execution, same harness conventions as the other unit-photo-sets suites.
import assert from "node:assert/strict";
import { canonicalUrl, createPhotoDb, expectReject, seedSet, setActor } from "./unit-photo-sets-harness.mjs";

const nonce = (char) => char.repeat(32);

// ---------------------------------------------------------------------------
// 1. B2: a Listed unit can swap its active set atomically via select_unit_photo_set.
// ---------------------------------------------------------------------------
const db = await createPhotoDb();
await db.exec("insert into public.units(id_unit,status) values ('U1','Masuk')");
const setA = await seedSet(db, "U1", 4, true, 1);
const setB = await seedSet(db, "U1", 4, false, 2);

// Walk the harness transition chain Masuk → QC → Ready → Listed.
await db.exec("update public.units set status='QC' where id_unit='U1'");
await db.exec("update public.units set status='Ready' where id_unit='U1'");
await db.exec("update public.units set status='Listed', harga_listing=1000000 where id_unit='U1'");

// The old guard rejected exactly this call with 'cannot be cleared while unit is Listed'.
await db.query("select public.select_unit_photo_set('U1',$1)", [setB]);

const selectedAfterSwap = (await db.query(
  "select id_set from public.unit_photo_sets where id_unit='U1' and is_selected",
)).rows.map((row) => row.id_set);
assert.deepEqual(selectedAfterSwap, [setB], "exactly the new set must remain selected after the swap");
assert.equal(
  (await db.query("select count(*)::int n from public.unit_photos p join public.unit_photo_sets s on s.id_set=p.id_set where s.id_unit='U1' and s.is_selected")).rows[0].n,
  4,
  "the selected set must still expose its four photos",
);

// A swap onto an incomplete set must fail and leave the current selection untouched.
const setC = await seedSet(db, "U1", 3, false, 3);
await expectReject(
  db.query("select public.select_unit_photo_set('U1',$1)", [setC]),
  /exactly four photos/i,
);
assert.deepEqual(
  (await db.query("select id_set from public.unit_photo_sets where id_unit='U1' and is_selected")).rows.map((row) => row.id_set),
  [setB],
  "a failed swap must roll back atomically",
);

// Direct table DML without the swap GUC stays forbidden on Listed units (guard intact).
await db.exec("reset role");
await expectReject(
  db.query("update public.unit_photo_sets set is_selected=false where id_set=$1", [setB]),
  /cannot be cleared while unit is Listed/i,
);
// Under the GUC (the RPC's own transaction scope) the same DML is the swap path.
await db.exec("select set_config('app.photo_set_swap','on',false)");
await db.query("update public.unit_photo_sets set is_selected=false where id_set=$1", [setB]);
await db.exec("select set_config('app.photo_set_swap','',false)");
// The RPC still works repeatedly on a Listed unit (re-select the same set).
await db.query("select public.select_unit_photo_set('U1',$1)", [setB]);
// clear_unit_photo_set_selection keeps refusing on Listed units (unchanged contract).
await setActor(db, "owner");
await expectReject(
  db.query("select public.clear_unit_photo_set_selection('U1')"),
  /not Listed/i,
);
console.log("B2 swap-while-Listed passed");

// ---------------------------------------------------------------------------
// 2. B3: complete_unit_photo_cleanup handles both branches without rolling back.
// ---------------------------------------------------------------------------
// 2a. Expired, unconsumed authorization: the issued path is the pending object.
const db2 = await createPhotoDb();
await db2.exec("insert into public.units(id_unit,status) values ('X1','Ready'),('Y1','Ready')");
const expSet = await seedSet(db2, "X1", 4, false, 4);
const expPath = `X1/${expSet}/1-${nonce("a")}.webp`;
await db2.query(
  "select public.issue_unit_photo_upload('X1',$1,1::smallint,$2,'image/webp',clock_timestamp() - interval '1 minute')",
  [expSet, expPath],
);
const pendingExpired = (await db2.query("select issue_path,cleanup_path from public.get_unit_photo_cleanup('X1',$1)", [expSet])).rows;
assert.deepEqual(pendingExpired, [{ issue_path: expPath, cleanup_path: expPath }]);
// Storage object was already removed by the API before this call; metadata must now finalize.
await db2.query("select public.complete_unit_photo_cleanup('X1',$1,$2)", [expSet, expPath]);
assert.equal(
  (await db2.query("select count(*)::int n from public.unit_photo_upload_issues where storage_path=$1", [expPath])).rows[0].n,
  0,
  "expired issue row must be deleted, not rolled back forever",
);
await expectReject(
  db2.query("select public.complete_unit_photo_cleanup('X1',$1,$2)", [expSet, expPath]),
  /does not belong to unit and set/i,
);

// 2b. Replace branch: the issued path is committed, cleanup_path points at the old object.
const repSet = await seedSet(db2, "Y1", 4, false, 5);
const newPath = `Y1/${repSet}/1-${nonce("b")}.webp`;
const oldPath = `Y1/${repSet}/1-seed.webp`;
await db2.query(
  "select public.issue_unit_photo_upload('Y1',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')",
  [repSet, newPath],
);
await db2.query("select public.replace_unit_photo('Y1',$1,1::smallint,$2,null,'image/webp',10,null)", [repSet, newPath]);
const pendingReplace = (await db2.query("select issue_path,cleanup_path from public.get_unit_photo_cleanup('Y1',$1)", [repSet])).rows;
assert.deepEqual(pendingReplace, [{ issue_path: newPath, cleanup_path: oldPath }]);
await db2.query("select public.complete_unit_photo_cleanup('Y1',$1,$2)", [repSet, newPath]);
assert.equal(
  (await db2.query("select count(*)::int n from public.unit_photo_upload_issues where cleanup_completed_at is not null and storage_path=$1", [newPath])).rows[0].n,
  1,
  "replace-branch cleanup must be marked completed",
);
assert.equal((await db2.query("select count(*)::int n from public.get_unit_photo_cleanup('Y1',$1)", [repSet])).rows[0].n, 0);

// 2c. An unrelated path for the same unit/set is still rejected.
await expectReject(
  db2.query("select public.complete_unit_photo_cleanup('Y1',$1,$2)", [repSet, `Y1/${repSet}/9-${nonce("z")}.webp`]),
  /does not belong to unit and set/i,
);
console.log("B3 cleanup ordering passed");

await db.close();
await db2.close();
console.log("unit photo sets swap+cleanup regression passed");
