import assert from "node:assert/strict";
import { canonicalUrl, createPhotoDb, expectReject, seedSet, setActor } from "./unit-photo-sets-harness.mjs";

const db = await createPhotoDb();
await db.exec("insert into public.units(id_unit,status) values ('A','Ready'),('B','Ready'),('C','QC')");
const incomplete = await seedSet(db, "A", 3, false, 1);
await expectReject(db.query("select public.select_unit_photo_set('A',$1)", [incomplete]), /exactly four/i);
await expectReject(db.query("select public.select_unit_photo_set('B',$1)", [incomplete]), /does not belong/i);

for (const position of [0, -1]) {
  await expectReject(
    db.query("select public.commit_unit_photo('A',$1,$2::smallint,$3,$4)", [incomplete, position, `A/${position}.webp`, `https://example.test/${position}.webp`]),
    /between 1 and 4/i,
  );
}
await expectReject(db.query("select public.commit_unit_photo('A',$1,null,$2,$3)", [incomplete, "A/null.webp", "https://example.test/null.webp"]), /null value|not-null/i);
await expectReject(db.query("select public.commit_unit_photo('A',$1,1.5,$2,$3)", [incomplete, "A/fraction.webp", "https://example.test/fraction.webp"]), /function .* does not exist/i);
await expectReject(db.query("insert into public.unit_photos(id_set,position,storage_path,public_url) values($1,1,'duplicate','duplicate')", [incomplete]), /unique constraint/i);
await expectReject(db.query("select public.commit_unit_photo('A',$1,1::smallint,$2,$3,'image/webp',10,null)", [incomplete, `A/${incomplete}/1-invalid.webp`, "https://attacker.test/invalid.webp"]), /canonical photo path|authorization/i);

const replaySet = (await db.query("select id_set from public.create_unit_photo_set('A')")).rows[0].id_set;
const replayPath = `A/${replaySet}/1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp`;
const conflictPath = `A/${replaySet}/1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp`;
await db.query("select public.issue_unit_photo_upload('A',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [replaySet, replayPath]);
const commitSql = "select (public.commit_unit_photo('A',$1,1::smallint,$2,$3,'image/webp',10,$4)).id_photo id_photo";
const committed = (await db.query(commitSql, [replaySet, replayPath, canonicalUrl(replayPath), "a".repeat(64)])).rows[0];
const replayed = (await db.query(commitSql, [replaySet, replayPath, canonicalUrl(replayPath), "a".repeat(64)])).rows[0];
assert.equal(replayed.id_photo, committed.id_photo);
assert.equal((await db.query("select count(*)::int count from public.unit_photos where id_set=$1 and position=1", [replaySet])).rows[0].count, 1);
await db.query("select public.issue_unit_photo_upload('A',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [replaySet, conflictPath]);
await expectReject(db.query(commitSql, [replaySet, conflictPath, canonicalUrl(conflictPath), "b".repeat(64)]), /different object/i);

const selected = await seedSet(db, "A", 4, true, 2);
await expectReject(db.query("delete from public.unit_photo_sets where id_set=$1", [selected]), /selected/i);
await expectReject(db.query("delete from public.unit_photos where id_set=$1 and position=1", [selected]), /selected/i);
await expectReject(db.query("update public.unit_photos set position=4 where id_set=$1 and position=1", [selected]), /selected/i);
await expectReject(db.query("update public.unit_photos set id_set=$1 where id_set=$2 and position=1", [incomplete, selected]), /selected/i);

await expectReject(db.exec("update public.units set status='Listed' where id_unit='B'"), /harga_listing/i);
await db.exec("reset role");
await db.exec("update public.units set harga_listing=100 where id_unit='B'");
const completeUnselected = await seedSet(db, "B", 4, false, 1);
assert.ok(completeUnselected);
await expectReject(db.exec("update public.units set status='Listed' where id_unit='B'"), /complete selected photo set/i);

await db.exec("update public.units set harga_listing=100 where id_unit='A'; update public.units set status='Listed' where id_unit='A'");
await expectReject(db.query("select public.clear_unit_photo_set_selection('A')"), /not Listed/i);
await expectReject(db.exec("update public.units set status='Listed' where id_unit='C'"), /Transisi status/i);

const replacementPath = `A/${selected}/2-0123456789abcdef0123456789abcdef.webp`;
await db.query("select public.issue_unit_photo_upload('A',$1,2::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [selected, replacementPath]);
await db.query("select public.replace_unit_photo('A',$1,2::smallint,$2,$3,'image/webp',10,null)", [selected, replacementPath, canonicalUrl(replacementPath)]);
assert.deepEqual(
  (await db.query("select position,public_url from public.unit_photos where id_set=$1 order by position", [selected])).rows.map(row => row.position),
  [1, 2, 3, 4],
);
assert.deepEqual((await db.query("select public_url,content_type,byte_size from public.unit_photos where id_set=$1 and position=2", [selected])).rows[0], { public_url: canonicalUrl(replacementPath), content_type: "image/webp", byte_size: 10 });

console.log("unit photo sets invariant tests passed");
await db.close();
