import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { normalizeNameKey } from "../../../../lib/normalize";
import hierarchyData from "../../../../assets/hierarchia.json";
import skLabels from "../../../../assets/langs/sk.json";
import czLabels from "../../../../assets/langs/cs.json";
import plLabels from "../../../../assets/langs/pl.json";

// „🔎 Skontrolovať zaradenia": AI prejde hotový zoznam produktov z letáku a
// nahlási len ZJAVNE zlé zaradenia (údené karé v obyčajnej krkovičke, šunka v
// šunkovej saláme, mozzarella v tvrdých syroch, kurča v bravčovom…) s návrhom.
// Nič sa nemení samo — editor ukáže upozornenie a návrh sa použije klikom.

type HierarchyItem = {
  Kategória: string;
  Podkategórie: { Podkategória: string; Zaradenia: { Zaradenie: string }[] }[];
};

type InItem = {
  i: number;
  name: string;
  note?: string;
  amount?: string;
  unit?: string;
  placementKey?: string;
  subcategoryKey?: string;
  /** Ako bol rovnaký produkt zaradený doteraz v databáze (doplní server). */
  history?: string;
};

const LABELS: Record<string, Record<string, string>> = {
  sk: skLabels as Record<string, string>,
  cz: czLabels as Record<string, string>,
  pl: plLabels as Record<string, string>,
};

const PATHS: Record<string, string> = {};
// Kľúč zaradenia nie je jedinečný (napr. „mozarella" je v mäkkých aj tvrdých
// syroch) → presná cesta podľa podkategória|zaradenie.
const SUB_PATHS: Record<string, string> = {};
/** Všetky podkategórie, v ktorých je daný kľúč zaradenia. */
const KEY_SUBS: Record<string, string[]> = {};
const placementLines: string[] = [];
for (const cat of hierarchyData as HierarchyItem[]) {
  const sk = LABELS.sk;
  const catLabel = sk[cat["Kategória"]] || cat["Kategória"];
  placementLines.push(`\n## ${catLabel}`);
  for (const sub of cat["Podkategórie"]) {
    const subLabel = sk[sub["Podkategória"]] || sub["Podkategória"];
    const keys: string[] = [];
    for (const z of sub["Zaradenia"]) {
      const key = z["Zaradenie"];
      const label = sk[key] || key;
      const path = `${catLabel} > ${subLabel} > ${label}`;
      if (!PATHS[key]) PATHS[key] = path;
      SUB_PATHS[`${sub["Podkategória"]}|${key}`] = path;
      (KEY_SUBS[key] ||= []).push(sub["Podkategória"]);
      keys.push(`${key}:${label}`);
    }
    if (keys.length) placementLines.push(`  ${subLabel}: ${keys.join(", ")}`);
  }
}
const PLACEMENTS_PROMPT = placementLines.join("\n");

const SYSTEM = `You are a strict quality checker for a grocery price-comparison app (Slovakia, Czechia, Poland).
Each product from a store flyer has already been assigned a placement (category > subcategory > placement). Find the products whose placement is CLEARLY WRONG for what the product IS.

Read the WHOLE product: name AND note AND amount. Typical mistakes to catch:
- processing state ignored: "údené"/"uzené"/"wędzone" (smoked), "sušené", "mrazené", "marinované", "obaľované", "varené" product placed in the plain/fresh raw-meat placement (e.g. "Údené karé" in fresh "Krkovička"/"Karé" → must be smoked meat);
- ham vs. salami: "šunka"/"šunka výberová" placed in "šunková saláma" (and vice versa);
- cheese type: fresh mozzarella (balls in brine, typically 100–250 g, also "mini"/"perličky"), burrata, cottage, lučina, feta = SOFT cheese ("Mäkké a tavené syry"), even though a "Mozarella" placement also exists under hard cheeses — that one is ONLY for block/grated pizza mozzarella; eidam, gouda, ementál = hard;
- wrong animal: chicken ("kurča", "kuracie", "kurczak") placed under pork/beef (e.g. "bravčová panenka"); pork under poultry etc.;
- drink/food type mismatch (juice vs. syrup, beer vs. cider, yogurt vs. dessert, …).
- "history" (when present) = how the store owner placed this SAME product in earlier flyers, with counts. It is strong evidence: if the current placement matches the dominant history, do NOT report it unless the name clearly contradicts it. If the current placement differs from a clear history majority, report it and suggest the history placement (unless history is obviously wrong for the name).
Do NOT nitpick: if the placement is acceptable or only a borderline choice, do not report it. When unsure, do not report. Never report products just because the name is in Czech or Polish.

For each wrong product return: "i" (its index), "problem" = a short reason in SLOVAK (max ~12 words, mention the decisive word, e.g. "v názve je „údené“, ale je v čerstvej krkovičke"), and "suggest" = the best placement key from the list below (the part before ":"), or "" if none fits.
Return ONLY JSON: {"issues":[{"i":0,"problem":"...","suggest":"..."}]}. Empty list if everything is fine.

PLACEMENT LIST (key:label):
${PLACEMENTS_PROMPT}`;

async function callModel(items: InItem[]) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const fn = process.env.SUPABASE_OPENAI_FUNCTION || "openai-chat-completion";
  if (!supabaseUrl || !key) throw new Error("Chýba Supabase URL / service role kľúč v .env.local.");
  const model = (process.env.OPENAI_CHECK_MODEL || process.env.OPENAI_VISION_MODEL || "gpt-6-luna").trim();
  const tuning = /^(gpt-6|gpt-5\.\d)/i.test(model)
    ? { reasoning_effort: process.env.OPENAI_CHECK_EFFORT || "medium", max_completion_tokens: 12000 }
    : { temperature: 0, max_completion_tokens: 4000 };
  const lines = items.map((it) =>
    JSON.stringify({
      i: it.i,
      name: it.name,
      note: it.note || "",
      amount: `${it.amount || ""} ${it.unit || ""}`.trim(),
      placement: it.placementKey
        ? SUB_PATHS[`${it.subcategoryKey || ""}|${it.placementKey}`] || PATHS[it.placementKey] || it.placementKey
        : "(none)",
      ...(it.history ? { history: it.history } : {}),
    }),
  );
  const res = await fetch(`${supabaseUrl.replace(/\/$/, "")}/functions/v1/${fn}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      response_format: { type: "json_object" },
      ...tuning,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: `PRODUCTS (one JSON per line):\n${lines.join("\n")}` },
      ],
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`AI zlyhala (${res.status}): ${text.slice(0, 300)}`);
  const data = JSON.parse(text) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  };
  const parsed = JSON.parse(data.choices?.[0]?.message?.content || "{}") as {
    issues?: { i?: number; problem?: string; suggest?: string }[];
  };
  return { issues: parsed.issues || [], usage: data.usage };
}

// Databáza ako učiteľ: rovnaký produkt (name_key) vo VŠETKÝCH obchodoch krajiny
// → ako ho zákazník doteraz zaraďoval. Pri chybe sa kontrola robí bez histórie.
async function attachHistory(items: InItem[], country: string) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !["sk", "cz", "pl"].includes(country)) return;
  try {
    const db = createClient(url, key);
    const keys = [...new Set(items.map((it) => normalizeNameKey(it.name)).filter(Boolean))];
    const votes = new Map<string, Map<string, number>>();
    for (let k = 0; k < keys.length; k += 150) {
      const { data, error } = await db
        .from("master_products_v2")
        .select("name_key,subcategory,placement")
        .eq("country", country)
        .in("name_key", keys.slice(k, k + 150))
        .limit(5000);
      if (error) return;
      for (const r of data || []) {
        if (!r.placement) continue;
        const m = votes.get(r.name_key) || new Map<string, number>();
        const pk = `${r.subcategory || ""}|${r.placement}`;
        m.set(pk, (m.get(pk) || 0) + 1);
        votes.set(r.name_key, m);
      }
    }
    for (const it of items) {
      const m = votes.get(normalizeNameKey(it.name));
      if (!m) continue;
      it.history = [...m.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([pk, n]) => `${SUB_PATHS[pk] || PATHS[pk.split("|")[1]] || pk} (${n}×)`)
        .join("; ");
    }
  } catch {
    /* bez histórie */
  }
}

export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { items?: InItem[]; country?: string };
    const items = (body.items || []).filter((it) => it && typeof it.i === "number" && (it.name || "").trim());
    if (!items.length) return NextResponse.json({ ok: true, issues: [] });
    await attachHistory(items, String(body.country || "").toLowerCase());
    const CHUNK = 60;
    const chunks: InItem[][] = [];
    for (let k = 0; k < items.length; k += CHUNK) chunks.push(items.slice(k, k + CHUNK));
    const results = await Promise.all(chunks.map(callModel));
    const valid = new Set(items.map((it) => it.i));
    const byIdx = new Map(items.map((it) => [it.i, it]));
    const issues = results
      .flatMap((r) => r.issues)
      .filter((x) => typeof x.i === "number" && valid.has(x.i) && (x.problem || "").trim())
      .map((x) => {
        const suggest = x.suggest && PATHS[x.suggest] ? x.suggest : "";
        const cur = byIdx.get(x.i as number);
        // Rovnaký kľúč v inej podkategórii (mozarella: tvrdé → mäkké).
        const subs = suggest ? KEY_SUBS[suggest] || [] : [];
        const suggestSub =
          suggest === cur?.placementKey
            ? subs.find((s) => s !== cur?.subcategoryKey) || ""
            : subs[0] || "";
        return { i: x.i as number, problem: (x.problem || "").trim(), suggest, suggestSub };
      })
      // Návrh zhodný s aktuálnym zaradením (aj podkategóriou) nie je chyba.
      .filter((x) => !(x.suggest && x.suggest === byIdx.get(x.i)?.placementKey && !x.suggestSub));
    // $ za 1M tokenov (vstup, cache, výstup) — gpt-6-luna.
    let cost = 0;
    for (const r of results) {
      const p = r.usage?.prompt_tokens || 0;
      const c = r.usage?.prompt_tokens_details?.cached_tokens || 0;
      const o = r.usage?.completion_tokens || 0;
      cost += ((p - c) * 0.1 + c * 0.01 + o * 0.5) / 1_000_000;
    }
    return NextResponse.json({ ok: true, issues, costUsd: Number(cost.toFixed(4)) });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
