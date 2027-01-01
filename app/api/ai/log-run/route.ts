import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// Záznam opráv: jeden riadok na nahratý leták (čo navrhla AI vs. čo zákazník
// nahral). Slúži na meranie presnosti podľa obchodu a na učenie. Nikdy
// nesmie zablokovať nahratie — chyba sa len vráti.
export async function POST(req: Request) {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) return NextResponse.json({ ok: false, error: "Chýba Supabase konfigurácia" }, { status: 500 });
    const b = await req.json();
    const int = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);
    const changes = Array.isArray(b.changes)
      ? b.changes.slice(0, 900).map((c: Record<string, unknown>) => ({
          name: String(c.name || "").slice(0, 200),
          field: String(c.field || "").slice(0, 20),
          ai: String(c.ai || "").slice(0, 200),
          final: String(c.final || "").slice(0, 200),
        }))
      : [];
    const row = {
      country: String(b.country || "").slice(0, 4),
      shop: String(b.shop || "").slice(0, 80),
      date_from: String(b.date_from || "").slice(0, 10),
      n_ai: int(b.n_ai),
      n_saved: int(b.n_saved),
      n_added: int(b.n_added),
      n_deleted: int(b.n_deleted),
      n_edited: int(b.n_edited),
      changes,
    };
    if (!row.country || !row.shop) return NextResponse.json({ ok: false, error: "Chýba krajina alebo obchod" }, { status: 400 });
    const db = createClient(url, key);
    const { error } = await db.from("ai_flyer_runs").insert(row);
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "Neznáma chyba" }, { status: 500 });
  }
}
