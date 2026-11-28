import assert from "node:assert/strict";
import { clearPhotoSelection, createPhotoSet, deletePhotoSet, retryCleanup, selectPhotoSet, uploadPhoto } from "../../app/(dashboard)/units/[id]/photo-set-controller.ts";

const calls = [];
const deps = { request: async (input) => { calls.push(input); return { ok: true, status: 200, body: { cleanupPending: true } }; } };

// Given the live controller API used by PhotoSetManager; When manager actions execute; Then canonical requests are produced.
await createPhotoSet(deps);
await selectPhotoSet(deps, "set-1");
await clearPhotoSelection(deps);
await deletePhotoSet(deps, "set-2");
await retryCleanup(deps, "set-1");
assert.deepEqual(calls.map(({ method, body }) => [method, body]), [
  ["POST", {}],
  ["PUT", { action: "select", setId: "set-1" }],
  ["PUT", { action: "clear" }],
  ["DELETE", { setId: "set-2" }],
  ["POST", { action: "cleanup", setId: "set-1" }],
]);

// Given a successful cleanup retry; When the controller receives pending=false; Then the manager may clear its retry state.
const cleanupResponses = [
  { ok: true, status: 200, body: { pending: true } },
  { ok: true, status: 200, body: { pending: false } },
];
const cleanupDeps = { request: async () => cleanupResponses.shift() };
assert.equal((await retryCleanup(cleanupDeps, "set-1")).body.pending, true);
assert.equal((await retryCleanup(cleanupDeps, "set-1")).body.pending, false);

// Given a valid upload input; When the upload controller is called; Then it owns only commit payload validation, not signed-URL transport.
const uploadResult = await uploadPhoto(deps, { setId: "set-1", position: 1, file: { type: "image/webp", size: 10 }, replace: false });
assert.equal(uploadResult.ok, true);
assert.deepEqual(calls.at(-1)?.body, { setId: "set-1", position: 1, contentType: "image/webp", byteSize: 10 });
console.log("photo-set manager controller integration contracts passed");
