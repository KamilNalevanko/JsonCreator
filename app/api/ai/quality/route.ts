import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// Prehľad kvality AI podľa obchodu (z ai_flyer_runs). Len lokálny editor.
export async function GET() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ ok: false, error: "Chýba Supabase konfigurácia" }, { status: 500 });
  const db = createClient(url, key);
  const { data, error } = await db
    .from("ai_flyer_runs")
    .select("id, created_at, country, shop, date_from, n_ai, n_saved, n_added, n_deleted, n_edited, changes")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  const runs = (data || []).map((r) => {
    const ch = (r.changes as { field: string; final?: string }[]) || [];
    const by = (f: string) => ch.filter((c) => c.field === f).length;
    // Od 1.1.2027 sa zapisuje aj dôvod zmazania: duplicita / bez zaradenia
    // nie je chyba AI (zaradenie chýba v hierarchii). Staršie letáky: všetko.
    const del = ch.filter((c) => c.field === "_deleted");
    const delDup = del.filter((c) => c.final === "dup").length;
    const delNoPl = del.filter((c) => c.final === "nozar").length;
    const hasDetail = del.length > 0;
    return {
      id: r.id,
      created_at: r.created_at,
      country: r.country,
      shop: r.shop,
      date_from: r.date_from,
      n_ai: r.n_ai,
      n_saved: r.n_saved,
      n_added: r.n_added,
      n_deleted: r.n_deleted,
      n_edited: r.n_edited,
      price: by("price_sale"),
      amount: by("amount"),
      name: by("name"),
      placement: by("placement"),
      del_dup: hasDetail ? delDup : 0,
      del_noplacement: hasDetail ? delNoPl : 0,
      // zmazania, ktoré sú naozaj chybou AI
      del_ai: hasDetail ? Math.max(0, r.n_deleted - delDup - delNoPl) : r.n_deleted,
    };
  });
  return NextResponse.json({ ok: true, runs });
}
