import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { cancelServiceSchema, serviceIdSchema } from "@/lib/validation/service";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: RouteContext) {
  try {
    const supabase = await createClient();
    const { data: authData } = await supabase.auth.getUser();
    const role = authData.user?.app_metadata.role;

    if (!authData.user) return NextResponse.json({ error: "Sesi login diperlukan." }, { status: 401 });
    if (role !== "owner") return NextResponse.json({ error: "Hanya Owner yang dapat membatalkan service order." }, { status: 403 });

    const id = serviceIdSchema.safeParse((await params).id.toUpperCase());
    const input = cancelServiceSchema.safeParse(await request.json().catch(() => null));
    if (!id.success) return NextResponse.json({ error: id.error.issues[0]?.message }, { status: 400 });
    if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message }, { status: 400 });

    const { data, error } = await supabase.rpc("cancel_service", {
      p_id_servis: id.data,
      p_alasan: input.data.reason,
      p_idempotency_key: input.data.idempotencyKey,
      p_parts_returned: input.data.partsReturned,
    }).single();

    if (error || !data) {
      const notFound = error?.code === "P0002";
      const invalid = error?.code === "P0001" || error?.code === "23514";
      return NextResponse.json(
        { error: notFound ? "Order servis tidak ditemukan." : invalid ? "Order servis tidak dapat dibatalkan." : "Pembatalan servis gagal." },
        { status: notFound ? 404 : invalid ? 400 : 500 },
      );
    }

    if (typeof data !== "object" || data === null || !("status" in data) || data.status !== "Dibatalkan") {
      return NextResponse.json({ error: "Pembatalan servis gagal diverifikasi." }, { status: 502 });
    }

    return NextResponse.json({ service: data });
  } catch (error) {
    console.error("POST /api/service/[id]/cancel failed", error);
    return NextResponse.json({ error: "Terjadi kesalahan server." }, { status: 500 });
  }
}
