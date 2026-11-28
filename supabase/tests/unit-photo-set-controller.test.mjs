import assert from "node:assert/strict";
import { clearPhotoSelection, createPhotoSet, deletePhotoSet, retryCleanup, selectPhotoSet, uploadPhoto, validatePhoto } from "../../app/(dashboard)/units/[id]/photo-set-controller.ts";

const calls = [];
const deps = { request: async (input) => { calls.push(input); return { ok: true, status: 200, body: { cleanupPending: true } }; } };
// Given valid manager actions; When each action executes; Then the canonical handler payload is sent.
await createPhotoSet(deps); await selectPhotoSet(deps, "set-1"); await clearPhotoSelection(deps); await deletePhotoSet(deps, "set-2"); await retryCleanup(deps, "set-1");
assert.deepEqual(calls.map((call) => [call.method, call.body]), [["POST", {}], ["PUT", { action: "select", setId: "set-1" }], ["PUT", { action: "clear" }], ["DELETE", { setId: "set-2" }], ["POST", { action: "cleanup", setId: "set-1" }]]);
// Given malformed files; When upload validation runs; Then unsafe files are rejected before any request.
assert.match(validatePhoto({ type: "text/plain", size: 1 }) ?? "", /JPG/); assert.match(validatePhoto({ type: "image/png", size: 5_242_881 }) ?? "", /5 MB/); assert.equal((await uploadPhoto(deps, { setId: "set-1", position: 1, file: { type: "image/webp", size: 10 }, replace: false })).ok, true);
assert.equal(calls.at(-1)?.body.position, 1);
console.log("photo-set controller behavior passed");
