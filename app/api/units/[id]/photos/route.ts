import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  isBoundUnitPhotoPath,
  photoCleanupSchema,
  photoCommitSchema,
  photoReplaceSchema,
  photoExtensionSchema,
  photoSelectionSchema,
  photoSetDeleteSchema,
  photoUploadIssueSchema,
} from "../../../../../lib/validation/unit-photo.ts";

const bucket = "unit-photos";
const mimeExtensions = { "image/jpeg": ["jpg", "jpeg"], "image/png": ["png"], "image/webp": ["webp"] } as const;
type Client = SupabaseClient;
type Context = { readonly params: Promise<{ readonly id: string }> };
export type PhotoClientFactory = () => Promise<Client>;

type Access =
  | { readonly ok: true; readonly client: Client; readonly role: string }
  | { readonly ok: false; readonly response: NextResponse };

async function access(mutation: boolean, factory: PhotoClientFactory): Promise<Access> {
  const client = await factory();
  const { data } = await client.auth.getUser();
  if (!data.user) return { ok: false, response: NextResponse.json({ error: "Sesi login diperlukan." }, { status: 401 }) };
  const role = typeof data.user.app_metadata.role === "string" ? data.user.app_metadata.role : "";
  if (mutation && role !== "admin" && role !== "owner") return { ok: false, response: NextResponse.json({ error: "Hanya admin dan owner yang dapat mengelola foto." }, { status: 403 }) };
  return { ok: true, client, role };
}

async function unitExists(client: Client, id: string): Promise<boolean> {
  const { data, error } = await client.from("units").select("id_unit").eq("id_unit", id).maybeSingle();
  return !error && data !== null;
}

async function setOwned(client: Client, unitId: string, setId: string): Promise<boolean> {
  const { data, error } = await client.from("unit_photo_sets").select("id_set").eq("id_set", setId).eq("id_unit", unitId).maybeSingle();
  return !error && data !== null;
}

async function objectMetadata(client: Client, path: string) {
  const separator = path.lastIndexOf("/");
  const folder = path.slice(0, separator);
  const name = path.slice(separator + 1);
  const { data, error } = await client.storage.from(bucket).list(folder, { search: name, limit: 2 });
  if (error) return { kind: "storage_error" as const };
  const object = data.find((entry) => entry.name === name);
  if (!object) return { kind: "missing" as const };
  return { kind: "found" as const, size: object.metadata?.size, contentType: object.metadata?.mimetype };
}

function compatibleExtension(contentType: keyof typeof mimeExtensions, extension: string): extension is typeof photoExtensionSchema._output {
  const parsed = photoExtensionSchema.safeParse(extension);
  return parsed.success && mimeExtensions[contentType].some((allowed) => allowed === parsed.data);
}

function rpcFailure(message: string | undefined): NextResponse {
  const text = message ?? "Operasi foto gagal.";
  if (/not found|tidak ditemukan|does not belong/i.test(text)) return NextResponse.json({ error: text }, { status: 404 });
  if (/selected|exactly four|contain exactly|cannot|conflict|duplicate|unique/i.test(text)) return NextResponse.json({ error: text }, { status: 409 });
  return NextResponse.json({ error: text }, { status: 400 });
}

function parseBody<T>(result: { readonly success: true; readonly data: T } | { readonly success: false }): T | NextResponse {
  return result.success ? result.data : NextResponse.json({ error: "Payload foto tidak valid." }, { status: 400 });
}

export function createPhotoHandlers(factory: PhotoClientFactory) {
async function GET(_request: Request, { params }: Context) {
  const auth = await access(false, factory);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  if (!(await unitExists(auth.client, id))) return NextResponse.json({ error: "Unit tidak ditemukan." }, { status: 404 });
  const { data, error } = await auth.client.from("unit_photo_sets").select("id_set, display_ordinal, is_selected, created_at, unit_photos(id_photo, position, storage_path, public_url, content_type, byte_size, checksum)").eq("id_unit", id).order("display_ordinal");
  if (error) return NextResponse.json({ error: "Set foto gagal dimuat." }, { status: 500 });
  return NextResponse.json({ sets: data });
}

async function POST(request: Request, { params }: Context) {
  const auth = await access(true, factory);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  if (!(await unitExists(auth.client, id))) return NextResponse.json({ error: "Unit tidak ditemukan." }, { status: 404 });
  const body: unknown = await request.json().catch(() => null);
  if (typeof body === "object" && body !== null && "action" in body) {
    const cleanup = photoCleanupSchema.safeParse(body);
    if (cleanup.success) return cleanupIssued(auth.client, id, cleanup.data.setId);
    const issue = parseBody(photoUploadIssueSchema.safeParse(body));
    if (issue instanceof NextResponse) return issue;
    if (!(await setOwned(auth.client, id, issue.setId))) return NextResponse.json({ error: "Set foto tidak ditemukan." }, { status: 404 });
    if (!compatibleExtension(issue.contentType, issue.extension)) return NextResponse.json({ error: "MIME dan ekstensi tidak cocok." }, { status: 400 });
    const uploads = await Promise.all(issue.positions.map(async (position) => {
      const path = `${id}/${issue.setId}/${position}-${randomBytes(16).toString("hex")}.${issue.extension}`;
      const issued = await auth.client.rpc("issue_unit_photo_upload", { p_id_unit: id, p_id_set: issue.setId, p_position: position, p_storage_path: path, p_content_type: issue.contentType, p_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() });
      if (issued.error) return null;
      const { data, error } = await auth.client.storage.from(bucket).createSignedUploadUrl(path, { upsert: false });
      if (error || !data) {
        await auth.client.rpc("cancel_unit_photo_upload", { p_id_unit: id, p_id_set: issue.setId, p_storage_path: path });
        return null;
      }
      return { position, path, token: data.token, signedUrl: data.signedUrl };
    }));
    if (uploads.some((upload) => upload === null)) return NextResponse.json({ error: "Signed upload gagal diterbitkan." }, { status: 500 });
    return NextResponse.json({ uploads });
  }
  const { data, error } = await auth.client.rpc("create_unit_photo_set", { p_id_unit: id });
  return error ? rpcFailure(error.message) : NextResponse.json({ set: data }, { status: 201 });
}

async function PUT(request: Request, { params }: Context) {
  const auth = await access(true, factory);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  if (!(await unitExists(auth.client, id))) return NextResponse.json({ error: "Unit tidak ditemukan." }, { status: 404 });
  const body: unknown = await request.json().catch(() => null);
  const selection = photoSelectionSchema.safeParse(body);
  if (selection.success) {
    const rpc = selection.data.action === "select" ? "select_unit_photo_set" : "clear_unit_photo_set_selection";
    const args = selection.data.action === "select" ? { p_id_unit: id, p_id_set: selection.data.setId } : { p_id_unit: id };
    const { data, error } = await auth.client.rpc(rpc, args);
    return error ? rpcFailure(error.message) : NextResponse.json({ set: data ?? null });
  }
  const replacement = photoReplaceSchema.safeParse(body);
  if (replacement.success) return replacePhoto(auth.client, id, replacement.data);
  const commit = parseBody(photoCommitSchema.safeParse(body));
  if (commit instanceof NextResponse) return commit;
  if (!(await setOwned(auth.client, id, commit.setId))) return NextResponse.json({ error: "Set foto tidak ditemukan." }, { status: 404 });
  const extension = commit.path.split(".").at(-1);
  if (!extension || !compatibleExtension(commit.contentType, extension) || !isBoundUnitPhotoPath({ path: commit.path, unitId: id, setId: commit.setId, position: commit.position, extension })) return NextResponse.json({ error: "Path, MIME, atau ekstensi tidak cocok." }, { status: 400 });
  const verified = await objectMetadata(auth.client, commit.path);
  if (verified.kind === "missing") return NextResponse.json({ error: "Object upload tidak ditemukan." }, { status: 404 });
  if (verified.kind === "storage_error") return NextResponse.json({ error: "Object upload gagal diverifikasi." }, { status: 503 });
  if (verified.size !== commit.byteSize || verified.contentType !== commit.contentType) return NextResponse.json({ error: "Metadata object tidak cocok." }, { status: 400 });
  // public_url is derived inside the RPC from the canonical storage path; the route never supplies one.
  const { data, error } = await auth.client.rpc("commit_unit_photo", { p_id_unit: id, p_id_set: commit.setId, p_position: commit.position, p_storage_path: commit.path, p_public_url: null, p_content_type: commit.contentType, p_byte_size: commit.byteSize, p_checksum: commit.checksum ?? null });
  return error ? rpcFailure(error.message) : NextResponse.json({ photo: data });
}

async function DELETE(request: Request, { params }: Context) {
  const auth = await access(true, factory);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const body: unknown = await request.json().catch(() => null);
  const parsed = parseBody(photoSetDeleteSchema.safeParse(body));
  if (parsed instanceof NextResponse) return parsed;
  const { data: pathsData, error: reserveError } = await auth.client.rpc("begin_unit_photo_set_deletion", { p_id_unit: id, p_id_set: parsed.setId });
  if (reserveError) return rpcFailure(reserveError.message);
  const paths = (pathsData ?? []).map((photo: { readonly storage_path: string }) => photo.storage_path);
  for (const path of paths) {
    const removal = await auth.client.storage.from(bucket).remove([path]);
    if (removal.error) return NextResponse.json({ error: "Cleanup Storage belum selesai; retry request yang sama." }, { status: 503 });
    const verification = await objectMetadata(auth.client, path);
    if (verification.kind !== "missing") return NextResponse.json({ error: "Penghapusan object belum dapat diverifikasi; metadata dipertahankan." }, { status: 503 });
  }
  const { error } = await auth.client.rpc("delete_unit_photo_set", { p_id_unit: id, p_id_set: parsed.setId });
  return error ? rpcFailure(error.message) : NextResponse.json({ deleted: true, paths });
}

async function replacePhoto(client: Client, unitId: string, input: typeof photoReplaceSchema._output) {
  if (!(await setOwned(client, unitId, input.setId))) return NextResponse.json({ error: "Set foto tidak ditemukan." }, { status: 404 });
  const extension = input.path.split(".").at(-1);
  if (!extension || !compatibleExtension(input.contentType, extension) || !isBoundUnitPhotoPath({ path: input.path, unitId, setId: input.setId, position: input.position, extension })) return NextResponse.json({ error: "Path replacement tidak valid." }, { status: 400 });
  const verified = await objectMetadata(client, input.path);
  if (verified.kind !== "found") return NextResponse.json({ error: "Object replacement belum dapat diverifikasi." }, { status: verified.kind === "missing" ? 404 : 503 });
  if (verified.size !== input.byteSize || verified.contentType !== input.contentType) return NextResponse.json({ error: "Metadata object replacement tidak cocok." }, { status: 400 });
  const { data: old } = await client.from("unit_photos").select("storage_path").eq("id_set", input.setId).eq("position", input.position).maybeSingle();
  if (!old) return NextResponse.json({ error: "Posisi foto tidak ditemukan." }, { status: 404 });
  // public_url is derived inside the RPC from the canonical storage path; the route never supplies one.
  const { data, error } = await client.rpc("replace_unit_photo", { p_id_unit: unitId, p_id_set: input.setId, p_position: input.position, p_storage_path: input.path, p_public_url: null, p_content_type: input.contentType, p_byte_size: input.byteSize, p_checksum: input.checksum ?? null });
  if (error) return rpcFailure(error.message);
  const cleanup = await client.storage.from(bucket).remove([old.storage_path]);
  if (!cleanup.error) await client.rpc("complete_unit_photo_cleanup", { p_id_unit: unitId, p_id_set: input.setId, p_storage_path: input.path });
  return NextResponse.json({ photo: data, cleanupPending: cleanup.error !== null, oldPath: old.storage_path });
}

async function cleanupIssued(client: Client, unitId: string, setId: string) {
  if (!(await setOwned(client, unitId, setId))) return NextResponse.json({ error: "Set foto tidak ditemukan." }, { status: 404 });
  const pending = await client.rpc("get_unit_photo_cleanup", { p_id_unit: unitId, p_id_set: setId });
  if (pending.error) return NextResponse.json({ error: "Cleanup foto gagal dimuat." }, { status: 503 });
  const cleaned: string[] = [];
  for (const item of pending.data ?? []) {
    const removal = await client.storage.from(bucket).remove([item.cleanup_path]);
    if (removal.error) return NextResponse.json({ cleaned, pending: true }, { status: 503 });
    const verification = await objectMetadata(client, item.cleanup_path);
    if (verification.kind !== "missing") return NextResponse.json({ cleaned, pending: true }, { status: 503 });
    const complete = await client.rpc("complete_unit_photo_cleanup", { p_id_unit: unitId, p_id_set: setId, p_storage_path: item.issue_path });
    if (complete.error) return NextResponse.json({ cleaned, pending: true }, { status: 503 });
    cleaned.push(item.cleanup_path);
  }
  return NextResponse.json({ cleaned, pending: false });
}
return { GET, POST, PUT, DELETE };
}

const productionFactory: PhotoClientFactory = async () => (await import("../../../../../lib/supabase/server.ts")).createClient();
export const { GET, POST, PUT, DELETE } = createPhotoHandlers(productionFactory);
