import assert from "node:assert/strict";
import { canonicalUrl, createPhotoDb, expectReject, seedSet } from "./unit-photo-sets-harness.mjs";

const db = await createPhotoDb();
await db.exec("insert into public.units(id_unit,status) values ('RACE','Ready')");
const first = await seedSet(db, "RACE", 4, false, 1);
const second = await seedSet(db, "RACE", 4, false, 2);

const third = (await db.query("select id_set from public.create_unit_photo_set('RACE')")).rows[0].id_set;
const pathA = `RACE/${third}/1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp`;
const pathB = `RACE/${third}/1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp`;
await db.query("select public.issue_unit_photo_upload('RACE',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [third, pathA]);
await db.query("select public.issue_unit_photo_upload('RACE',$1,1::smallint,$2,'image/webp',clock_timestamp()+interval '1 hour')", [third, pathB]);
const commitResults = await Promise.allSettled([
  db.query("select public.commit_unit_photo('RACE',$1,1::smallint,$2,$3,'image/webp',10,null)", [third, pathA, canonicalUrl(pathA)]),
  db.query("select public.commit_unit_photo('RACE',$1,1::smallint,$2,$3,'image/webp',10,null)", [third, pathB, canonicalUrl(pathB)]),
]);
assert.equal(commitResults.filter(result => result.status === "fulfilled").length, 1);
assert.equal((await db.query("select count(*)::int n from public.unit_photos where id_set=$1", [third])).rows[0].n, 1);

const selectionResults = await Promise.allSettled([
  db.query("select public.select_unit_photo_set('RACE',$1)", [first]),
  db.query("select public.select_unit_photo_set('RACE',$1)", [second]),
]);
assert.ok(selectionResults.some(result => result.status === "fulfilled"));
assert.deepEqual(
  (await db.query(`
    select count(*)::int selected_count,
      coalesce(min(photo_count),0)::int selected_photo_count
    from (
      select s.id_set,count(p.id_photo)::int photo_count
      from public.unit_photo_sets s join public.unit_photos p using(id_set)
      where s.id_unit='RACE' and s.is_selected group by s.id_set
    ) selected
  `)).rows[0],
  { selected_count: 1, selected_photo_count: 4 },
);

const selectedId = (await db.query("select id_set from public.unit_photo_sets where id_unit='RACE' and is_selected")).rows[0].id_set;
await Promise.allSettled([
  db.query("select public.select_unit_photo_set('RACE',$1)", [selectedId === first ? second : first]),
  db.query("select public.begin_unit_photo_set_deletion('RACE',$1)", [selectedId]),
]);
await expectReject(db.query("select public.select_unit_photo_set('RACE',$1)", [selectedId]), /selected|deletion|cannot/i);
const finalState = (await db.query(`
  select count(*)::int selected_count,
    count(*) filter(where photo_count=4)::int complete_selected_count
  from (
    select s.id_set,s.is_selected,count(p.id_photo)::int photo_count
    from public.unit_photo_sets s left join public.unit_photos p using(id_set)
    where s.id_unit='RACE' group by s.id_set,s.is_selected
  ) sets where is_selected
`)).rows[0];
assert.equal(finalState.selected_count, finalState.complete_selected_count);
assert.ok(finalState.selected_count <= 1);

console.log("unit photo sets PGlite interleaving invariants passed");
console.log("REAL_POSTGRES_CONCURRENCY_REQUIRED: run concurrent commit/select/delete from independent PostgreSQL sessions before release");
await db.close();
