"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";

export function CancelServiceButton({ idServis, hasPartLogs }: { idServis: string; hasPartLogs: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [partsReturned, setPartsReturned] = useState(!hasPartLogs);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  function openDialog() {
    setError("");
    setReason("");
    setPartsReturned(!hasPartLogs);
    setIdempotencyKey(crypto.randomUUID());
    setOpen(true);
  }

  async function handleCancel() {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/service/${idServis}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason, idempotencyKey, partsReturned }),
      });
      const body = (await res.json()) as { error?: string };
      if (!res.ok) {
        setError(body.error ?? "Gagal membatalkan service.");
        return;
      }
      router.refresh();
      setOpen(false);
    } catch {
      setError("Tidak dapat terhubung ke server.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <button className="rounded-xl border-2 border-red-600 px-4 py-2 text-sm font-bold text-red-600 hover:bg-red-50" onClick={openDialog} type="button">Batalkan</button>
      {open && (
        <dialog className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 open:flex" open onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="mx-4 w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <p className="text-lg font-black">Batalkan service order?</p>
            <p className="mt-2 text-sm text-stone-600">Aksi ini atomik dan tidak bisa dibatalkan.</p>
            <label className="mt-5 block text-sm font-bold">Alasan pembatalan
              <textarea className="mt-2 w-full rounded-xl border border-[#dde5de] px-4 py-3" maxLength={500} onChange={(event) => setReason(event.target.value)} required rows={3} value={reason} />
            </label>
            {hasPartLogs && <label className="mt-4 flex gap-3 text-sm font-bold"><input checked={partsReturned} onChange={(event) => setPartsReturned(event.target.checked)} type="checkbox" /> Saya mengonfirmasi part fisik sudah dikembalikan.</label>}
            {error && <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
            <div className="mt-6 flex justify-end gap-3">
              <button className="rounded-xl px-4 py-2 font-bold text-stone-600 hover:bg-stone-100" disabled={loading} onClick={() => setOpen(false)} type="button">Tutup</button>
              <button className="rounded-xl bg-red-600 px-4 py-2 font-bold text-white hover:bg-red-700 disabled:opacity-50" disabled={loading || !reason.trim() || (hasPartLogs && !partsReturned)} onClick={handleCancel} type="button">{loading ? "Memproses..." : "Ya, batalkan"}</button>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}
