"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import type { unitPhotoSetSchema } from "@/lib/validation/unit";
import { clearPhotoSelection, createPhotoSet, deletePhotoSet, PHOTO_TYPES, retryCleanup, selectPhotoSet, validatePhoto } from "./photo-set-controller";

type UnitPhotoSet = z.infer<typeof unitPhotoSetSchema>;
type Busy = string | null;
type BatchItem = { readonly file: File; readonly position: number };
type BatchState = { readonly setId: string; readonly items: readonly BatchItem[] };
type UploadResponse = { readonly uploads: readonly { readonly position: number; readonly path: string; readonly signedUrl: string }[] };

type PhotoSetManagerProps = {
  readonly unitId: string;
  readonly sets: readonly UnitPhotoSet[];
  readonly canManage: boolean;
  readonly unitStatus: string;
};

function messageFrom(response: Response, fallback: string): Promise<string> {
  return response.json().then((body: unknown) => {
    if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") return body.error;
    return fallback;
  }).catch(() => fallback);
}

export function PhotoSetManager({ unitId, sets, canManage, unitStatus }: PhotoSetManagerProps) {
  const router = useRouter();
  const canClearSelection = unitStatus !== "Listed";
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [cleanupSetId, setCleanupSetId] = useState<string | null>(null);
  const [batch, setBatch] = useState<BatchState | null>(null);
  const [inputResetVersion, setInputResetVersion] = useState(0);
  const [lightbox, setLightbox] = useState<{ readonly set: UnitPhotoSet; readonly index: number } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (lightbox && !dialog.open) dialog.showModal();
    if (!lightbox && dialog.open) dialog.close();
  }, [lightbox]);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLightbox(null);
      if (event.key === "ArrowLeft") setLightbox((current) => current && ({ ...current, index: (current.index - 1 + current.set.photos.length) % current.set.photos.length }));
      if (event.key === "ArrowRight") setLightbox((current) => current && ({ ...current, index: (current.index + 1) % current.set.photos.length }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  async function request(url: string, init: RequestInit, success: string) {
    setError("");
    setStatus("");
    try {
      const response = await fetch(url, init);
      const body = await response.json().catch(() => ({})) as { readonly error?: string; readonly cleanupPending?: boolean; readonly pending?: boolean };
      if (!response.ok) {
        setError(response.status === 409 ? "Data berubah. Halaman diperbarui, coba lagi." : body.error ?? "Operasi foto gagal.");
        router.refresh();
        return false;
      }
      setStatus(success);
      router.refresh();
      return body;
    } catch (cause) {
      if (cause instanceof TypeError) setError("Tidak dapat terhubung ke server.");
      else throw cause;
      return false;
    } finally {
      setBusy(null);
    }
  }

  const controllerDeps = {
    request: async ({ method, body }: { readonly method: string; readonly body: Record<string, unknown> }) => {
      const result = await request(
        `/api/units/${unitId}/photos`,
        { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        "",
      );
      return { ok: result !== false, status: result === false ? 500 : 200, body: typeof result === "object" ? result : undefined };
    },
  };

  async function createSet() {
    if (busy !== null) return;
    setBusy("create");
    const result = await createPhotoSet(controllerDeps);
    if (result.ok) setStatus("Set foto baru dibuat.");
  }

  async function selectSet(set: UnitPhotoSet) {
    if (!set.is_complete || busy !== null) return;
    setBusy(`select-${set.id_set}`);
    const result = await selectPhotoSet(controllerDeps, set.id_set);
    if (result.ok) setStatus("Set foto dipilih.");
  }

  async function clearSelection() {
    if (!canClearSelection || busy !== null) return;
    setBusy("clear");
    const result = await clearPhotoSelection(controllerDeps);
    if (result.ok) setStatus("Pilihan set dihapus.");
  }

  async function cleanup(setId: string) {
    if (busy !== null) return;
    setBusy(`cleanup-${setId}`);
    const result = await retryCleanup(controllerDeps, setId);
    if (result.ok && result.body?.cleanupPending !== true && result.body?.pending !== true) setCleanupSetId(null);
    if (result.ok) setStatus("Cleanup foto selesai.");
  }

  async function deleteSet(set: UnitPhotoSet) {
    if (busy !== null || set.is_selected || !window.confirm(`Hapus Set ${set.display_ordinal} permanen? Semua fotonya akan dihapus.`)) return;
    setBusy(`delete-${set.id_set}`);
    const result = await deletePhotoSet(controllerDeps, set.id_set);
    if (result.ok) setStatus("Set foto dihapus.");
  }

  function chooseFiles(set: UnitPhotoSet, files: readonly File[]) {
    setError("");
    setStatus("");
    if (files.length === 0) {
      setBatch(null);
      return;
    }

    const invalid = files.find((file) => validatePhoto(file) !== null);
    if (invalid) {
      setBatch(null);
      setError("Setiap foto harus JPG, PNG, atau WebP dan maksimal 5 MB.");
      return;
    }

    const remaining = 4 - set.photo_count;
    if (set.is_complete && files.length !== 4) {
      setBatch(null);
      setError("Untuk mengganti set lengkap, pilih tepat 4 foto sekaligus.");
      return;
    }
    if (!set.is_complete && files.length > remaining) {
      setBatch(null);
      setError(`Hanya bisa upload ${remaining} foto lagi.`);
      return;
    }

    const occupied = new Set(set.photos.map((photo) => photo.position));
    const positions = set.is_complete
      ? [1, 2, 3, 4]
      : [1, 2, 3, 4].filter((position) => !occupied.has(position));
    setBatch({
      setId: set.id_set,
      items: files.map((file, index) => ({ file, position: positions[index] as number })),
    });
  }

  async function uploadBatch(set: UnitPhotoSet) {
    if (!batch || batch.setId !== set.id_set || batch.items.length === 0 || busy !== null) return;
    const items = [...batch.items].sort((left, right) => left.position - right.position);
    setBusy(`batch-${set.id_set}`);
    setError("");
    setStatus("Menyiapkan upload...");

    try {
      const groups = new Map<string, BatchItem[]>();
      for (const item of items) {
        const group = groups.get(item.file.type) ?? [];
        group.push(item);
        groups.set(item.file.type, group);
      }

      const issueFailures: string[] = [];
      const slots: { readonly position: number; readonly file: File; readonly path: string; readonly signedUrl: string }[] = [];
      await Promise.all([...groups.entries()].map(async ([contentType, group]) => {
        const extension = contentType === "image/webp" ? "webp" : contentType === "image/png" ? "png" : "jpg";
        const response = await fetch(`/api/units/${unitId}/photos`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "issue", setId: set.id_set, positions: group.map((item) => item.position), contentType, extension }),
        });
        if (!response.ok) {
          issueFailures.push(await messageFrom(response, "Signed upload gagal diterbitkan."));
          return;
        }
        const issued = await response.json() as UploadResponse;
        for (const upload of issued.uploads) {
          const item = group.find((candidate) => candidate.position === upload.position);
          if (item) slots.push({ position: upload.position, file: item.file, path: upload.path, signedUrl: upload.signedUrl });
        }
      }));

      if (issueFailures.length > 0) {
        setError(issueFailures[0]);
        return;
      }
      if (slots.length !== items.length) {
        setError("Slot upload tidak lengkap. Coba lagi.");
        return;
      }

      setStatus(`Upload 0/${slots.length}...`);
      let uploaded = 0;
      const directResults = await Promise.allSettled(slots.map(async (slot) => {
        const response = await fetch(slot.signedUrl, {
          method: "PUT",
          headers: { "Content-Type": slot.file.type },
          body: slot.file,
        });
        if (!response.ok) throw new Error(`Upload foto posisi ${slot.position} gagal.`);
        uploaded += 1;
        setStatus(`Upload ${uploaded}/${slots.length}...`);
      }));

      const uploadedSlots = slots.filter((_, index) => directResults[index]?.status === "fulfilled");
      const uploadFailures = directResults.flatMap((result, index) => result.status === "rejected"
        ? [result.reason instanceof Error ? result.reason.message : `Upload posisi ${slots[index]?.position} gagal.`]
        : []);

      setStatus("Menyimpan...");
      const commitResults = await Promise.allSettled(uploadedSlots.map(async (slot) => {
        const replacing = set.photos.some((photo) => photo.position === slot.position);
        const response = await fetch(`/api/units/${unitId}/photos`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(replacing ? { action: "replace" } : {}),
            setId: set.id_set,
            position: slot.position,
            path: slot.path,
            contentType: slot.file.type,
            byteSize: slot.file.size,
          }),
        });
        if (!response.ok) throw new Error(await messageFrom(response, `Posisi ${slot.position} gagal disimpan.`));
        const result = await response.json() as { readonly cleanupPending?: boolean };
        if (result.cleanupPending) setCleanupSetId(set.id_set);
      }));

      const commitFailures = commitResults.flatMap((result) => result.status === "rejected"
        ? [result.reason instanceof Error ? result.reason.message : "Penyimpanan gagal."]
        : []);
      const problems = [...uploadFailures, ...commitFailures];
      const succeeded = uploadedSlots.length - commitFailures.length;
      setStatus(problems.length === 0
        ? `${succeeded} foto berhasil diupload.`
        : `${succeeded} foto tersimpan. Gagal: ${problems.join("; ")}.`);
      setBatch(null);
      setInputResetVersion((version) => version + 1);
      router.refresh();
    } catch (cause) {
      if (cause instanceof TypeError) setError("Tidak dapat terhubung ke server.");
      else throw cause;
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="rounded-2xl border border-stone-200 bg-white p-4 sm:p-6" aria-labelledby="photo-sets-heading">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-amber-700">Media internal</p>
          <h2 id="photo-sets-heading" className="mt-1 text-2xl font-black">Set foto unit</h2>
          <p className="mt-2 text-sm text-stone-600">Pilih beberapa foto sekaligus, lalu upload dalam satu proses. Label Set 1, Set 2 dibuat otomatis.</p>
        </div>
        {canManage && (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={createSet} disabled={busy !== null} className="min-h-11 rounded-xl bg-[#198929] px-4 py-3 font-bold text-white hover:bg-[#147522] disabled:cursor-wait disabled:opacity-60">
              {busy === "create" ? "Membuat..." : "Buat set foto"}
            </button>
            <button type="button" onClick={clearSelection} disabled={busy !== null || !canClearSelection} title={!canClearSelection ? "Pilihan set tidak dapat dihapus saat unit berstatus Listed." : undefined} className="min-h-11 rounded-xl border border-stone-300 px-4 py-3 font-bold text-stone-700 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50">
              Hapus pilihan
            </button>
          </div>
        )}
      </div>

      {error && <p className="mt-4 rounded-xl bg-red-50 p-3 text-sm text-red-700" role="alert">{error}</p>}
      {status && <p className="mt-4 rounded-xl bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{status}</p>}

      {sets.length === 0 ? (
        <p className="mt-6 rounded-xl bg-stone-50 p-4 text-sm text-stone-600">Belum ada set foto.</p>
      ) : (
        <div className="mt-6 space-y-5">
          {sets.map((set) => (
            <PhotoSetCard
              key={set.id_set}
              set={set}
              canManage={canManage}
              busy={busy}
              canClearSelection={canClearSelection}
              cleanupPending={cleanupSetId === set.id_set}
              selectedFileCount={batch?.setId === set.id_set ? batch.items.length : 0}
              inputResetVersion={inputResetVersion}
              onSelect={selectSet}
              onClear={clearSelection}
              onCleanup={cleanup}
              onDelete={deleteSet}
              onChooseFiles={chooseFiles}
              onUpload={uploadBatch}
              onOpen={(index, opener) => {
                openerRef.current = opener ?? null;
                setLightbox({ set, index });
              }}
            />
          ))}
        </div>
      )}

      {lightbox && (
        <dialog
          ref={dialogRef}
          aria-labelledby="photo-lightbox-title"
          onClose={() => { setLightbox(null); openerRef.current?.focus(); }}
          onClick={(event) => { if (event.target === dialogRef.current) setLightbox(null); }}
          className="fixed inset-0 z-50 m-0 flex h-full w-full max-h-full max-w-full items-center justify-center bg-black/90 p-4 backdrop:bg-black/50 [&:not([open])]:hidden"
        >
          <div className="flex max-h-full max-w-full flex-col items-center">
            <h2 id="photo-lightbox-title" className="sr-only">Pratinjau foto Set {lightbox.set.display_ordinal}</h2>
            <Image
              className="max-h-[86vh] max-w-[92vw] rounded-lg object-contain"
              src={lightbox.set.photos[lightbox.index]?.public_url ?? ""}
              alt={`Set ${lightbox.set.display_ordinal}, foto ${lightbox.index + 1}`}
              width={1600}
              height={1200}
              sizes="92vw"
              quality={90}
            />
            <div className="mt-3 flex items-center gap-2 text-white">
              <button type="button" className="min-h-11 min-w-11 rounded-full bg-white/10" onClick={() => setLightbox({ ...lightbox, index: (lightbox.index - 1 + lightbox.set.photos.length) % lightbox.set.photos.length })} aria-label="Foto sebelumnya">←</button>
              <span>{lightbox.index + 1} / {lightbox.set.photos.length}</span>
              <button type="button" className="min-h-11 min-w-11 rounded-full bg-white/10" onClick={() => setLightbox({ ...lightbox, index: (lightbox.index + 1) % lightbox.set.photos.length })} aria-label="Foto berikutnya">→</button>
              <button type="button" className="min-h-11 min-w-11 rounded-full bg-white/10" onClick={() => setLightbox(null)} aria-label="Tutup">✕</button>
            </div>
          </div>
        </dialog>
      )}
    </section>
  );
}

type PhotoSetCardProps = {
  readonly set: UnitPhotoSet;
  readonly canManage: boolean;
  readonly busy: Busy;
  readonly canClearSelection: boolean;
  readonly cleanupPending: boolean;
  readonly selectedFileCount: number;
  readonly inputResetVersion: number;
  readonly onSelect: (set: UnitPhotoSet) => void;
  readonly onClear: () => void;
  readonly onCleanup: (setId: string) => void;
  readonly onDelete: (set: UnitPhotoSet) => void;
  readonly onChooseFiles: (set: UnitPhotoSet, files: readonly File[]) => void;
  readonly onUpload: (set: UnitPhotoSet) => void;
  readonly onOpen: (index: number, opener?: HTMLButtonElement) => void;
};

function PhotoSetCard({ set, canManage, busy, canClearSelection, cleanupPending, selectedFileCount, inputResetVersion, onSelect, onClear, onCleanup, onDelete, onChooseFiles, onUpload, onOpen }: PhotoSetCardProps) {
  const remaining = 4 - set.photo_count;
  const uploading = busy === `batch-${set.id_set}`;

  return (
    <article className="rounded-xl border border-stone-200 bg-stone-50 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-black">Set {set.display_ordinal}</h3>
          <p className="text-sm text-stone-600">{set.photo_count}/4 foto · {set.is_complete ? "Lengkap" : "Draft"}</p>
          {!canClearSelection && <p className="mt-1 text-sm text-amber-800">Pilihan set tidak dapat dihapus saat unit berstatus Listed.</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {set.is_selected && <span className="rounded-full bg-[#198929] px-3 py-1 text-xs font-bold text-white">Terpilih</span>}
          {canManage && !set.is_selected && (
            <button type="button" className="min-h-11 rounded-lg border border-red-300 px-3 py-2 text-sm font-bold text-red-700 hover:bg-red-50 disabled:opacity-50" disabled={busy !== null} onClick={() => onDelete(set)}>Hapus set</button>
          )}
        </div>
      </div>

      {cleanupPending && canManage && (
        <button type="button" className="mt-3 min-h-11 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-bold text-amber-800 disabled:opacity-50" disabled={busy !== null} onClick={() => onCleanup(set.id_set)}>Coba cleanup lagi</button>
      )}

      {set.photos.length > 0 ? (
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {set.photos.map((photo, index) => (
            <button
              type="button"
              key={photo.id_photo}
              className="block w-full overflow-hidden rounded-xl"
              onClick={(event) => onOpen(index, event.currentTarget)}
              aria-label={`Lihat Set ${set.display_ordinal}, foto ${photo.position}`}
            >
              <Image
                className="aspect-[4/3] w-full object-cover"
                src={photo.public_url}
                alt={`Set ${set.display_ordinal}, foto ${photo.position}`}
                width={400}
                height={300}
                sizes="(max-width: 639px) calc((100vw - 44px) / 2), (max-width: 1023px) calc((100vw - 72px) / 3), 288px"
              />
            </button>
          ))}
        </div>
      ) : (
        <p className="mt-4 rounded-xl bg-white p-4 text-sm text-stone-500">Belum ada foto di set ini.</p>
      )}

      {canManage && (
        <form
          className="mt-4 rounded-xl bg-white p-4"
          onSubmit={(event) => {
            event.preventDefault();
            onUpload(set);
          }}
        >
          <label className="block text-sm font-bold text-stone-700">
            {set.is_complete ? "Ganti 4 foto sekaligus" : <>Tambah foto ({remaining} slot tersisa)</>}
            <input
              key={`${set.id_set}-${inputResetVersion}`}
              className="mt-2 block w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-[#198929] file:px-4 file:py-2 file:font-bold file:text-white hover:file:bg-[#147522]"
              type="file" multiple
              accept={PHOTO_TYPES.join(",")}
              required
              disabled={busy !== null}
              onChange={(event) => onChooseFiles(set, Array.from(event.target.files ?? []))}
            />
            <span className="mt-1 block text-xs font-normal text-stone-500">
              {set.is_complete ? "Pilih tepat 4 foto untuk mengganti set ini." : `JPG, PNG, atau WebP. Maks 5 MB per foto. Bisa pilih hingga ${remaining} foto sekaligus.`}
            </span>
          </label>
          {selectedFileCount > 0 && <p className="mt-2 text-sm text-stone-600">{selectedFileCount} foto siap diupload.</p>}
          <button
            className="mt-3 w-full rounded-xl bg-[#198929] px-4 py-3 font-bold text-white hover:bg-[#147522] disabled:cursor-wait disabled:opacity-60"
            type="submit"
            disabled={busy !== null || selectedFileCount === 0}
          >
            {uploading ? "Mengupload..." : "Upload foto"}
          </button>
        </form>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {canManage ? (
          <>
            <button type="button" className="min-h-11 rounded-lg bg-[#198929] px-3 py-2 text-sm font-bold text-white disabled:opacity-50" disabled={!set.is_complete || set.is_selected || busy !== null} onClick={() => onSelect(set)}>
              {busy === `select-${set.id_set}` ? "Memilih..." : "Pilih set"}
            </button>
            {set.is_selected && (
              <button type="button" className="min-h-11 rounded-lg border border-stone-300 px-3 py-2 text-sm font-bold text-stone-700 disabled:opacity-50" disabled={busy !== null || !canClearSelection} onClick={onClear}>Hapus pilihan</button>
            )}
            {!set.is_complete && <span className="text-sm text-stone-600">Lengkapi 4 foto untuk memilih.</span>}
            {set.is_selected && <span className="text-sm text-stone-600">Set terpilih tidak dapat dihapus; ganti keempat foto sekaligus.</span>}
          </>
        ) : (
          <span className="text-sm text-stone-600">Teknisi: lihat saja, tanpa kontrol pengelolaan.</span>
        )}
      </div>
    </article>
  );
}
