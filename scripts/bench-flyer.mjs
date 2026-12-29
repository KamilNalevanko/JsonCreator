// Meranie čítania letáku: čas, cena, úplnosť a presnosť oproti schváleným
// produktom toho letáku v master_products_v2 (to, čo zákazník reálne nahral).
//
//   node --env-file=.env.local scripts/bench-flyer.mjs --pdf leták.pdf
//     --shop billa --country sk --from 28.10.2026 [--pages 1-12] [--label base]
//
// Beží proti `npm run dev` (http://localhost:3000). Výsledok sa pripíše do
// scripts/bench-results.jsonl, aby sa dali porovnať zmeny.

import fs from "node:fs";
import * as mupdf from "mupdf";
import { createClient } from "@supabase/supabase-js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]]);
    return acc;
  }, []),
);
if (!args.pdf || !args.shop || !args.from) {
  console.error("Treba --pdf, --shop a --from (napr. 28.10.2026).");
  process.exit(1);
}
const url = args.url || "http://localhost:3000";

// Voliteľné orezanie na rozsah strán (napr. 1-12).
const src = mupdf.Document.openDocument(fs.readFileSync(args.pdf), "application/pdf").asPDF();
const total = src.countPages();
let first = 1;
let last = total;
if (args.pages) {
  const [a, b] = String(args.pages).split("-").map(Number);
  first = a;
  last = Math.min(b || a, total);
}
let pdfBytes;
if (first === 1 && last === total) {
  pdfBytes = fs.readFileSync(args.pdf);
} else {
  const out = new mupdf.PDFDocument();
  for (let i = first - 1; i < last; i++) out.graftPage(-1, src, i);
  pdfBytes = out.saveToBuffer("compress").asUint8Array();
}
console.log(`Leták: ${total} strán → testujem ${first}-${last}`);

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const { data: truthAll, error } = await db
  .from("master_products_v2")
  .select("name, placement, price_sale")
  .eq("country", args.country || "sk")
  .ilike("shop", `${args.shop}%`)
  .eq("date_from", args.from);
if (error) throw error;
const truth = truthAll;
console.log(`Schválených produktov letáku: ${truth.length}`);

const words = (s) =>
  new Set(
    (s || "")
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2)
      .map((w) => w.slice(0, 5)),
  );
const sim = (a, b) => {
  const A = words(a);
  const B = words(b);
  const inter = [...A].filter((w) => B.has(w)).length;
  return inter / Math.max(1, Math.min(A.size, B.size));
};
const price = (p) => {
  const n = parseFloat(String(p || "").replace(",", ".").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n.toFixed(2) : "";
};

const form = new FormData();
form.append("file", new Blob([pdfBytes], { type: "application/pdf" }), "test.pdf");
form.append("country", args.country || "sk");
form.append("shop", args.shop);
if (args.model) form.append("model", args.model); // len s ALLOW_MODEL_OVERRIDE=1
const t0 = Date.now();
const res = await fetch(`${url}/api/ai/parse-flyer`, { method: "POST", body: form });
const json = await res.json();
const secs = Math.round((Date.now() - t0) / 1000);
if (!res.ok) {
  console.log(`CHYBA ${res.status} ${JSON.stringify(json).slice(0, 400)}`);
  process.exit(1);
}
const items = json.items || [];
const cost = json.tokenStats?.estimatedCostUsd || 0;

// Párovanie 1:1 (každý schválený produkt sa dá spárovať len raz).
const pairs = [];
for (let i = 0; i < items.length; i++)
  for (let j = 0; j < truth.length; j++) {
    const s = sim(items[i].name, truth[j].name);
    if (s >= 0.6) pairs.push({ i, j, s, p: price(items[i].price_sale) === price(truth[j].price_sale) });
  }
pairs.sort((a, b) => Number(b.p) - Number(a.p) || b.s - a.s);
const usedI = new Set();
const usedJ = new Set();
let priceOk = 0;
let placeOk = 0;
for (const pr of pairs) {
  if (usedI.has(pr.i) || usedJ.has(pr.j)) continue;
  usedI.add(pr.i);
  usedJ.add(pr.j);
  if (pr.p) priceOk++;
  if (items[pr.i].placementKey === truth[pr.j].placement) placeOk++;
}
const matched = usedJ.size;
const row = {
  at: new Date().toISOString(),
  label: args.label || "",
  model: args.model || "",
  pdf: args.pdf.split(/[\\/]/).pop(),
  pages: `${first}-${last}`,
  secs,
  cost: Number(cost.toFixed(4)),
  items: items.length,
  truth: truth.length,
  recall: Number((matched / Math.max(1, truth.length)).toFixed(3)),
  extra: items.length - usedI.size,
  priceOk: Number((priceOk / Math.max(1, matched)).toFixed(3)),
  placementOk: Number((placeOk / Math.max(1, matched)).toFixed(3)),
  warnings: (json.coverageWarnings || json.warnings || []).length,
  prompt: json.tokenStats?.promptTokens,
  cached: json.tokenStats?.cachedPromptTokens,
};
console.table([row]);
const missed = truth.filter((_, j) => !usedJ.has(j)).map((t) => `${t.name} ${t.price_sale}`);
console.log(`Nenájdené (${missed.length}):\n  ` + missed.slice(0, 40).join("\n  "));
fs.appendFileSync("scripts/bench-results.jsonl", JSON.stringify(row) + "\n");
if (args.dump) fs.writeFileSync(args.dump, JSON.stringify({ row, items, missed, warnings: json.coverageWarnings || json.warnings || [] }, null, 2));
