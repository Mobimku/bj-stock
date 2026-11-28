import assert from "node:assert/strict";
import { createPhotoHandlers } from "../../app/api/units/[id]/photos/route.ts";

const unitId = "BJ-HP-2608-001";
const setId = "123e4567-e89b-42d3-a456-426614174000";
const context = { params: Promise.resolve({ id: unitId }) };
const jsonRequest = (method, body) => new Request("http://local/api", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function fakeClient(role, options = {}) {
  const calls = [];
  const objects = new Map(options.objects ?? []);
  const query = (table) => {
    const filters = {};
    const builder = {
      select: () => builder,
      eq: (key, value) => { filters[key] = value; return builder; },
      order: async () => ({ data: table === "unit_photo_sets" ? [] : null, error: null }),
      maybeSingle: async () => {
        if (table === "units") return { data: options.missingUnit ? null : { id_unit: unitId }, error: null };
        if (table === "unit_photo_sets") return { data: filters.id_set === setId ? { id_set: setId, is_selected: false, unit_photos: options.setPaths?.map((storage_path) => ({ storage_path })) ?? [] } : null, error: null };
        if (table === "unit_photos") return { data: { storage_path: options.oldPath ?? "old.webp" }, error: null };
        return { data: null, error: null };
      },
    };
    return builder;
  };
  return {
    calls,
    auth: { getUser: async () => ({ data: { user: role ? { app_metadata: { role } } : null } }) },
    from: query,
    rpc: async (name, args) => {
      calls.push(["rpc", name, args]);
      if (options.rpcErrors?.[name]) return { data: null, error: { message: options.rpcErrors[name] } };
      if (name === "get_unit_photo_cleanup") return { data: options.pending ?? [], error: null };
      if (name === "begin_unit_photo_set_deletion") return { data: (options.setPaths ?? []).map((storage_path) => ({ storage_path })), error: null };
      return { data: { id: name }, error: null };
    },
    storage: { from: () => ({
      createSignedUploadUrl: async (path) => { calls.push(["sign", path]); return options.signError ? { data: null, error: { message: "sign" } } : { data: { signedUrl: `https://signed/${path}`, token: "token" }, error: null }; },
      getPublicUrl: (path) => ({ data: { publicUrl: `https://public/${path}` } }),
      remove: async (paths) => { calls.push(["remove", paths]); if (options.removeError) return { error: { message: "remove" } }; if (!options.keepObjects) paths.forEach((path) => objects.delete(path)); return { error: null }; },
      list: async (folder, config) => {
        calls.push(["list", folder, config]);
        if (options.listError) return { data: [], error: { message: "list" } };
        const entries = [...objects.entries()].filter(([path]) => path.startsWith(`${folder}/`) && (!config?.search || path.endsWith(`/${config.search}`))).map(([path, metadata]) => ({ name: path.slice(folder.length + 1), metadata }));
        return { data: entries, error: null };
      },
    }) },
  };
}

async function body(response) { return response.json(); }

// Given anonymous auth; When listing; Then handler returns 401.
{
  const client = fakeClient(null); const response = await createPhotoHandlers(async () => client).GET(new Request("http://local"), context); assert.equal(response.status, 401);
}
// Given Teknisi; When reading and mutating; Then GET succeeds and mutation is forbidden.
{
  const client = fakeClient("teknisi"); const handlers = createPhotoHandlers(async () => client);
  assert.equal((await handlers.GET(new Request("http://local"), context)).status, 200);
  assert.equal((await handlers.POST(jsonRequest("POST", {}), context)).status, 403);
}
// Given Admin issuance; When signing succeeds; Then durable issuance precedes signing and exact binding is persisted.
{
  const client = fakeClient("admin"); const response = await createPhotoHandlers(async () => client).POST(jsonRequest("POST", { action: "issue", setId, positions: [2], contentType: "image/webp", extension: "webp" }), context);
  assert.equal(response.status, 200); assert.equal(client.calls[0][1], "issue_unit_photo_upload"); assert.equal(client.calls[1][0], "sign");
  assert.deepEqual(client.calls[0][2].p_id_unit, unitId); assert.equal(client.calls[0][2].p_position, 2);
}
// Given signing failure after issuance; When issuing; Then pending issuance is cancelled and no capability is returned.
{
  const client = fakeClient("admin", { signError: true }); const response = await createPhotoHandlers(async () => client).POST(jsonRequest("POST", { action: "issue", setId, positions: [1], contentType: "image/webp", extension: "webp" }), context);
  assert.equal(response.status, 500); assert.deepEqual(client.calls.map((call) => call[0] === "rpc" ? call[1] : call[0]), ["issue_unit_photo_upload", "sign", "cancel_unit_photo_upload"]); assert.equal((await body(response)).uploads, undefined);
}
// Given signing and cancellation failure; When issuing; Then durable pending issuance remains discoverable for stale cleanup.
{
  const client = fakeClient("admin", { signError: true, rpcErrors: { cancel_unit_photo_upload: "cancel failed" }, pending: [{ issue_path: "pending.webp", cleanup_path: "pending.webp" }] });
  const handlers = createPhotoHandlers(async () => client);
  const response = await handlers.POST(jsonRequest("POST", { action: "issue", setId, positions: [1], contentType: "image/webp", extension: "webp" }), context);
  assert.equal(response.status, 500);
  assert.equal(client.calls.some((call) => call[1] === "issue_unit_photo_upload"), true);
  assert.equal(client.calls.some((call) => call[1] === "cancel_unit_photo_upload"), true);
  const cleanup = await handlers.POST(jsonRequest("POST", { action: "cleanup", setId }), context);
  assert.equal(cleanup.status, 200);
  assert.equal(client.calls.some((call) => call[1] === "get_unit_photo_cleanup"), true);
}
// Given valid but unissued object; When committing; Then RPC rejection is observable as 400.
{
  const path = `${unitId}/${setId}/1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp`; const client = fakeClient("admin", { objects: [[path, { size: 10, mimetype: "image/webp" }]], rpcErrors: { commit_unit_photo: "Upload authorization not found" } });
  const response = await createPhotoHandlers(async () => client).PUT(jsonRequest("PUT", { setId, position: 1, path, contentType: "image/webp", byteSize: 10 }), context); assert.equal(response.status, 404);
}
// Given replacement metadata; When replacing and old deletion fails; Then full metadata reaches RPC and cleanup stays pending.
{
  const path = `${unitId}/${setId}/2-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp`; const checksum = "a".repeat(64); const client = fakeClient("admin", { objects: [[path, { size: 11, mimetype: "image/webp" }]], removeError: true });
  const response = await createPhotoHandlers(async () => client).PUT(jsonRequest("PUT", { action: "replace", setId, position: 2, path, contentType: "image/webp", byteSize: 11, checksum }), context);
  assert.equal((await body(response)).cleanupPending, true); const args = client.calls.find((call) => call[1] === "replace_unit_photo")[2]; assert.deepEqual([args.p_content_type, args.p_byte_size, args.p_checksum], ["image/webp", 11, checksum]);
}
// Given durable old-path cleanup; When retried; Then only cleanup_path is removed and completion is ownership-bound.
{
  const issuePath = `${unitId}/${setId}/2-cccccccccccccccccccccccccccccccc.webp`; const oldPath = `${unitId}/${setId}/2-old.webp`; const client = fakeClient("admin", { objects: [[oldPath, { size: 5 }], [issuePath, { size: 11 }]], pending: [{ issue_path: issuePath, cleanup_path: oldPath }] });
  const response = await createPhotoHandlers(async () => client).POST(jsonRequest("POST", { action: "cleanup", setId }), context); assert.equal(response.status, 200); assert.deepEqual(client.calls.find((call) => call[0] === "remove")[1], [oldPath]); assert.equal(client.calls.some((call) => call[0] === "remove" && call[1].includes(issuePath)), false); const complete = client.calls.find((call) => call[1] === "complete_unit_photo_cleanup")[2]; assert.deepEqual([complete.p_id_unit, complete.p_id_set, complete.p_storage_path], [unitId, setId, issuePath]);
}
// Given set deletion ambiguity; When remove/list/still-present fails; Then metadata deletion is never called.
for (const options of [{ removeError: true }, { listError: true }, { objects: [["set/photo.webp", { size: 1 }]], keepObjects: true }]) {
  const path = options.objects ? "set/photo.webp" : "missing.webp"; const client = fakeClient("admin", { ...options, setPaths: [path] }); const response = await createPhotoHandlers(async () => client).DELETE(jsonRequest("DELETE", { setId }), context); assert.equal(response.status, 503); assert.equal(client.calls.some((call) => call[1] === "delete_unit_photo_set"), false);
}
// Given malformed and missing entities; When invoked; Then boundary statuses remain 400/404/409.
{
  assert.equal((await createPhotoHandlers(async () => fakeClient("admin")).PUT(jsonRequest("PUT", { nope: true }), context)).status, 400);
  assert.equal((await createPhotoHandlers(async () => fakeClient("admin", { missingUnit: true })).POST(jsonRequest("POST", {}), context)).status, 404);
  const selected = fakeClient("admin", { setPaths: [`${unitId}/${setId}/1-dddddddddddddddddddddddddddddddd.webp`], rpcErrors: { begin_unit_photo_set_deletion: "Selected photo set cannot be deleted" } });
  assert.equal((await createPhotoHandlers(async () => selected).DELETE(jsonRequest("DELETE", { setId }), context)).status, 409);
  assert.equal(selected.calls.some((call) => call[0] === "remove"), false, "a selected set must never have Storage objects removed");
  assert.equal(selected.calls.some((call) => call[1] === "delete_unit_photo_set"), false);
}

console.log("unit photo set handler behavior passed");
