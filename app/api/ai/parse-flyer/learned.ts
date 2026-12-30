import type { SupabaseClient } from "@supabase/supabase-js";

// Učenie z opráv zákazníka (tabuľka ai_flyer_runs, plní ju editor pri nahratí).
// 1) Do pokynov pre AI ide pár posledných opráv TOHO ISTÉHO obchodu — AI sa
//    z nich naučí vzor (kartová cena, multipack, gramáž…), nie konkrétne hodnoty.
// 2) Názov, ktorý zákazník opravil na to isté aspoň v 2 rôznych letákoch,
//    sa opraví automaticky (jednorazová oprava sa nepreberá — mohla byť omyl).
//    Ďalšie poistky v route.ts: AI názov sa NEmení, ak je sám platným
//    produktom v databáze obchodu, a cieľový názov v nej musí existovať.

type Change = { name: string; field: string; ai: string; final: string };

export type Learned = {
  prompt: string;
  renames: Map<string, string>;
  runs: number;
};

const MAX_RUNS = Number(process.env.LEARN_MAX_RUNS || 30);
const MAX_PROMPT_LINES = Number(process.env.LEARN_PROMPT_LINES || 20);
const MIN_RENAME_RUNS = 2;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export async function loadLearned(db: SupabaseClient, country: string, shop: string): Promise<Learned> {
  const empty: Learned = { prompt: "", renames: new Map(), runs: 0 };
  if (!country || !shop || process.env.LEARN === "off") return empty;
  const { data, error } = await db
    .from("ai_flyer_runs")
    .select("id, date_from, changes")
    .eq("country", country)
    .eq("shop", shop)
    .order("created_at", { ascending: false })
    .limit(MAX_RUNS);
  if (error || !data?.length) return empty;

  // názov: ai → final → v koľkých letákoch
  // počíta sa podľa RÔZNYCH letákov (dátum od), nie podľa nahratí — ten istý
  // leták nahratý 2× nie je dôkaz
  const renameRuns = new Map<string, Map<string, Set<string>>>();
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const run of data as { id: number; date_from: string | null; changes: Change[] }[]) {
    const flyerId = String(run.date_from || run.id);
    for (const c of run.changes || []) {
      if (!c || !c.field) continue;
      const ai = String(c.ai || "").trim();
      const fin = String(c.final || "").trim();
      if (!ai || !fin || ai === fin) continue;
      if (c.field === "name") {
        const m = renameRuns.get(ai) || new Map<string, Set<string>>();
        const s = m.get(fin) || new Set<string>();
        s.add(flyerId);
        m.set(fin, s);
        renameRuns.set(ai, m);
      }
      // do pokynov: ceny a gramáže (tam sú opakované vzory); zaradenia
      // sa učia cez databázu (história zaradení), názvy cez premenovanie
      if (c.field !== "price_sale" && c.field !== "amount") continue;
      const key = `${c.field}|${c.name}`.toLowerCase();
      if (seen.has(key) || lines.length >= MAX_PROMPT_LINES) continue;
      seen.add(key);
      const what = c.field === "price_sale" ? "price" : "amount";
      lines.push(`- ${clip(c.name, 60)}: AI ${what} "${clip(ai, 30)}" → editor saved "${clip(fin, 30)}"`);
    }
  }

  const renames = new Map<string, string>();
  for (const [ai, m] of renameRuns) {
    const ranked = [...m.entries()].sort((a, b) => b[1].size - a[1].size);
    const [fin, runs] = ranked[0];
    // jednoznačné: najčastejšia oprava aspoň v 2 letákoch a žiadna iná rovnako častá
    if (runs.size >= MIN_RENAME_RUNS && (ranked.length === 1 || ranked[1][1].size < runs.size)) {
      renames.set(ai, fin);
    }
  }

  const prompt = lines.length
    ? `\n\nLEARNED FROM PAST CORRECTIONS (this shop): the human editor corrected these values in earlier flyers of THIS shop. Learn the PATTERN (which printed price this shop's editor wants — card/app/coupon price, price when buying N pieces, multipack total amount, per-100 g, etc.). Never copy these values; always read the current page:\n${lines.join("\n")}`
    : "";
  return { prompt, renames, runs: data.length };
}
