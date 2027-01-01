"use client";

import React, { useEffect, useMemo, useState } from "react";

type Run = {
  id: number;
  created_at: string;
  country: string;
  shop: string;
  date_from: string;
  n_ai: number;
  n_saved: number;
  n_added: number;
  n_deleted: number;
  n_edited: number;
  price: number;
  amount: number;
  name: number;
  placement: number;
  del_dup: number;
  del_noplacement: number;
  del_ai: number;
};

// Presnosť = koľko produktov z návrhu AI zákazník NEmusel meniť ani mazať
// a koľko nemusel pridávať. 100 % = leták išiel bez jedinej opravy.
const accuracy = (r: Run) => {
  const base = Math.max(1, r.n_ai + r.n_added);
  // zmazanie duplicity alebo produktu bez zaradenia v hierarchii nie je chyba AI
  const del = typeof r.del_ai === "number" ? r.del_ai : r.n_deleted;
  return Math.max(0, 1 - (r.n_edited + del + r.n_added) / base);
};
const pct = (x: number) => `${(x * 100).toFixed(1).replace(".", ",")} %`;
// Farby ako stránka Prehľad appky (tmavá zelená).
const BG = "#0F1412";
const CARD = "#18201C";
const BORDER = "#26312B";
const INK = "#E8EFEA";
const MUTED = "#8FA398";
const GOOD = "#53B175";
const BAD = "#F08A8A";
const color = (x: number) => (x >= 0.97 ? GOOD : x >= 0.9 ? "#E3B45B" : BAD);

export default function KvalitaPage() {
  const [runs, setRuns] = useState<Run[]>([]);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string>("");

  useEffect(() => {
    fetch("/api/ai/quality")
      .then((r) => r.json())
      .then((j) => (j.ok ? setRuns(j.runs) : setErr(j.error || "Chyba")))
      .catch(() => setErr("Chyba siete"));
  }, []);

  const shops = useMemo(() => {
    const m = new Map<string, Run[]>();
    for (const r of runs) {
      const k = `${r.country}|${r.shop}`;
      m.set(k, [...(m.get(k) || []), r]);
    }
    return [...m.entries()]
      .map(([k, list]) => {
        const last5 = list.slice(0, 5);
        const prev5 = list.slice(5, 10);
        const avg = (l: Run[]) => (l.length ? l.reduce((s, r) => s + accuracy(r), 0) / l.length : NaN);
        return { k, list, now: avg(last5), before: avg(prev5) };
      })
      .sort((a, b) => b.list.length - a.list.length);
  }, [runs]);

  const total = useMemo(() => {
    const ai = runs.reduce((s, r) => s + r.n_ai + r.n_added, 0);
    const fixes = runs.reduce((s, r) => s + r.n_edited + (typeof r.del_ai === "number" ? r.del_ai : r.n_deleted) + r.n_added, 0);
    return { letaky: runs.length, ai, fixes };
  }, [runs]);

  const card: React.CSSProperties = { background: CARD, border: `1px solid ${BORDER}`, borderRadius: 18, padding: "20px 24px" };

  return (
    <div style={{ minHeight: "100vh", background: BG, color: INK, fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif" }}>
      <main style={{ maxWidth: 1100, margin: "0 auto", padding: "32px 24px 60px" }}>
        <a href="/" style={{ fontSize: 16, color: MUTED, textDecoration: "none" }}>← späť do editora</a>
        <h1 style={{ fontSize: 34, fontWeight: 700, margin: "16px 0 8px" }}>🎯 Kvalita AI podľa obchodov</h1>
        <p style={{ color: MUTED, fontSize: 17, lineHeight: 1.6, margin: "0 0 24px", maxWidth: 820 }}>
          Pri každom nahratí letáku sa uloží, koľko produktov z návrhu AI bolo treba opraviť, zmazať alebo pridať.
          Z týchto opráv sa AI pri ďalšom letáku toho istého obchodu učí.
        </p>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 16, marginBottom: 28 }}>
          <div style={card}>
            <div style={{ color: MUTED, fontSize: 15 }}>Spracované letáky</div>
            <div style={{ fontSize: 36, fontWeight: 700, marginTop: 6 }}>{total.letaky}</div>
          </div>
          <div style={card}>
            <div style={{ color: MUTED, fontSize: 15 }}>Produkty / opravy</div>
            <div style={{ fontSize: 36, fontWeight: 700, marginTop: 6 }}>{total.ai} <span style={{ fontSize: 22, color: MUTED }}>/ {total.fixes}</span></div>
          </div>
          <div style={card}>
            <div style={{ color: MUTED, fontSize: 15 }}>Celková presnosť</div>
            <div style={{ fontSize: 36, fontWeight: 700, marginTop: 6, color: runs.length ? color(1 - total.fixes / Math.max(1, total.ai)) : MUTED }}>
              {runs.length ? pct(1 - total.fixes / Math.max(1, total.ai)) : "—"}
            </div>
          </div>
          <div style={card}>
            <div style={{ color: MUTED, fontSize: 15 }}>Cieľ</div>
            <div style={{ fontSize: 17, marginTop: 10, lineHeight: 1.5 }}>stabilne nad <b>97 %</b> → obchod môže ísť samostatne</div>
          </div>
        </div>

        {err && <div style={{ ...card, color: "#F08A8A", fontSize: 17 }}>{err}</div>}
        {!err && runs.length === 0 && (
          <div style={{ ...card, fontSize: 18, lineHeight: 1.6, textAlign: "center", padding: "40px 24px" }}>
            <div style={{ fontSize: 40, marginBottom: 8 }}>📭</div>
            Zatiaľ žiadne nahraté letáky so záznamom opráv.
            <div style={{ color: MUTED, fontSize: 16 }}>Prvé čísla sa objavia po nahratí letáku do databázy v novej verzii editora.</div>
          </div>
        )}

        {shops.map((s) => {
          const [country, shop] = s.k.split("|");
          const trend = Number.isFinite(s.before) ? s.now - s.before : NaN;
          return (
            <div key={s.k} style={{ ...card, margin: "14px 0" }}>
              <div
                style={{ display: "flex", gap: 22, alignItems: "center", cursor: "pointer", flexWrap: "wrap", fontSize: 17 }}
                onClick={() => setOpen(open === s.k ? "" : s.k)}
              >
                <b style={{ fontSize: 21 }}>{country.toUpperCase()} · {shop}</b>
                <span style={{ color: MUTED }}>{s.list.length} letákov</span>
                <span>posledných 5: <b style={{ color: color(s.now), fontSize: 20 }}>{pct(s.now)}</b></span>
                {Number.isFinite(trend) && (
                  <span style={{ color: trend >= 0 ? GOOD : BAD }}>
                    {trend >= 0 ? "▲" : "▼"} {Math.abs(trend * 100).toFixed(1).replace(".", ",")} b. oproti predošlým 5
                  </span>
                )}
                {s.now >= 0.97 && s.list.length >= 5 && <span title="5 letákov po sebe nad 97 %">✅ pripravený na samostatnosť</span>}
                <span style={{ marginLeft: "auto", color: MUTED }}>{open === s.k ? "▲ skryť" : "▼ detail"}</span>
              </div>
              {open === s.k && (
                <table style={{ width: "100%", marginTop: 16, borderCollapse: "collapse", fontSize: 16 }}>
                  <thead>
                    <tr style={{ textAlign: "left", color: MUTED, borderBottom: `1px solid ${BORDER}` }}>
                      {["Nahraté", "Leták od", "AI", "Opravené", "Zmazané (chyba AI / duplicita / bez zaradenia)", "Pridané", "cena / gramáž / názov / zaradenie", "Presnosť"].map((h) => (
                        <th key={h} style={{ padding: "8px 6px", fontWeight: 600 }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {s.list.map((r) => (
                      <tr key={r.id} style={{ borderBottom: `1px solid ${BORDER}` }}>
                        <td style={{ padding: "8px 6px" }}>{new Date(r.created_at).toLocaleString("sk-SK")}</td>
                        <td style={{ padding: "8px 6px" }}>{r.date_from}</td>
                        <td style={{ padding: "8px 6px" }}>{r.n_ai}</td>
                        <td style={{ padding: "8px 6px" }}>{r.n_edited}</td>
                        <td style={{ padding: "8px 6px" }}>{r.del_dup || r.del_noplacement ? `${r.del_ai} / ${r.del_dup} / ${r.del_noplacement}` : r.n_deleted}</td>
                        <td style={{ padding: "8px 6px" }}>{r.n_added}</td>
                        <td style={{ padding: "8px 6px" }}>{r.price} / {r.amount} / {r.name} / {r.placement}</td>
                        <td style={{ padding: "8px 6px", color: color(accuracy(r)), fontWeight: 700 }}>{pct(accuracy(r))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          );
        })}
      </main>
    </div>
  );
}
