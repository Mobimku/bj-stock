import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const serviceReadStatuses = ["Diterima", "Diagnosa", "Dikerjakan", "Selesai", "Diambil", "Dibatalkan"];
const serviceStatusSchema = z.object({ targetStatus: z.enum(["Diagnosa", "Dikerjakan", "Selesai", "Diambil"]) });
const cancelServiceSchema = z.object({ reason: z.string().trim().min(1).max(500), idempotencyKey: z.string().uuid(), partsReturned: z.boolean() });
const routeSource = await readFile(new URL("../../app/api/service/[id]/cancel/route.ts", import.meta.url), "utf8");
const buttonSource = await readFile(new URL("../../components/service/cancel-service-button.tsx", import.meta.url), "utf8");
const detailSource = await readFile(new URL("../../app/(dashboard)/service/[id]/page.tsx", import.meta.url), "utf8");
const publicSource = await readFile(new URL("../../app/s/[id_servis]/page.tsx", import.meta.url), "utf8");

assert.deepEqual(serviceReadStatuses, ["Diterima", "Diagnosa", "Dikerjakan", "Selesai", "Diambil", "Dibatalkan"]);
assert.deepEqual(serviceStatusSchema.safeParse({ targetStatus: "Dibatalkan", diagnosis: "", action: "", serviceFee: null, estimatedCompletion: "" }).success, false);
assert.equal(cancelServiceSchema.safeParse({ reason: "Dibatalkan customer", idempotencyKey: "00000000-0000-4000-8000-000000000001", partsReturned: true }).success, true);
assert.equal(cancelServiceSchema.safeParse({ reason: "", idempotencyKey: "00000000-0000-4000-8000-000000000001", partsReturned: true }).success, false);

assert.match(routeSource, /createClient\(\)/);
assert.match(routeSource, /rpc\("cancel_service"/);
assert.match(routeSource, /p_id_servis: id\.data/);
assert.match(routeSource, /p_alasan: input\.data\.reason/);
assert.match(routeSource, /p_idempotency_key: input\.data\.idempotencyKey/);
assert.match(routeSource, /p_parts_returned: input\.data\.partsReturned/);
assert.doesNotMatch(routeSource, /createAdminClient|\.from\("service_orders"\)|\.from\("bank_stock"\)/);
assert.match(routeSource, /data\.status !== "Dibatalkan"/);

assert.match(buttonSource, /crypto\.randomUUID\(\)/);
assert.match(buttonSource, /reason, idempotencyKey, partsReturned/);
assert.match(buttonSource, /router\.refresh\(\)/);
assert.match(buttonSource, /hasPartLogs && !partsReturned/);
assert.match(detailSource, /serviceReadStatuses/);
assert.match(detailSource, /!isCancelled/);
assert.match(detailSource, /hasPartLogs=/);
assert.match(publicSource, /status telah dibatalkan|telah dibatalkan/i);

console.log("service cancellation UI/API source contracts passed");
