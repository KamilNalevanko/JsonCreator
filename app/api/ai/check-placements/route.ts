import { NextResponse } from "next/server";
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

export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { items?: InItem[] };
    const items = (body.items || []).filter((it) => it && typeof it.i === "number" && (it.name || "").trim());
    if (!items.length) return NextResponse.json({ ok: true, issues: [] });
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
