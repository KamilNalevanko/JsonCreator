"use client";

import { useEffect, useMemo, useState } from "react";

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
};

// Presnosť = koľko produktov z návrhu AI zákazník NEmusel meniť ani mazať
// a koľko nemusel pridávať. 100 % = leták išiel bez jedinej opravy.
const accuracy = (r: Run) => {
  const base = Math.max(1, r.n_ai + r.n_added);
  return Math.max(0, 1 - (r.n_edited + r.n_deleted + r.n_added) / base);
};
const pct = (x: number) => `${(x * 100).toFixed(1).replace(".", ",")} %`;
const color = (x: number) => (x >= 0.97 ? "#1f9d55" : x >= 0.9 ? "#b7791f" : "#c53030");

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
    const fixes = runs.reduce((s, r) => s + r.n_edited + r.n_deleted + r.n_added, 0);
    return { letaky: runs.length, ai, fixes };
  }, [runs]);

  return (
    <main style={{ maxWidth: 1000, margin: "0 auto", padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <a href="/" style={{ fontSize: 14 }}>← späť do editora</a>
      <h1 style={{ fontSize: 26, margin: "12px 0 4px" }}>🎯 Kvalita AI podľa obchodov</h1>
      <p style={{ color: "#555", fontSize: 15, marginTop: 0 }}>
        Pri každom nahratí sa uloží, koľko produktov z návrhu AI zákazník musel opraviť, zmazať alebo pridať.
        Z týchto opráv sa AI pri ďalšom letáku toho istého obchodu učí. <b>Presnosť</b> = podiel produktov,
        ktoré prešli bez zásahu. Cieľ: stabilne nad 97 % → obchod môže ísť samostatne.
      </p>
      {err && <p style={{ color: "#c53030" }}>{err}</p>}
      {!err && runs.length === 0 && (
        <p style={{ fontSize: 16 }}>Zatiaľ žiadne nahraté letáky so záznamom opráv (začne sa plniť s novou verziou editora).</p>
      )}
      {runs.length > 0 && (
        <p style={{ fontSize: 15 }}>
          Spolu {total.letaky} letákov · {total.ai} produktov · {total.fixes} opráv · celková presnosť{" "}
          <b style={{ color: color(1 - total.fixes / Math.max(1, total.ai)) }}>{pct(1 - total.fixes / Math.max(1, total.ai))}</b>
        </p>
      )}
      {shops.map((s) => {
        const [country, shop] = s.k.split("|");
        const trend = Number.isFinite(s.before) ? s.now - s.before : NaN;
        return (
          <div key={s.k} style={{ border: "1px solid #ddd", borderRadius: 10, padding: 14, margin: "12px 0" }}>
            <div
              style={{ display: "flex", gap: 16, alignItems: "baseline", cursor: "pointer", flexWrap: "wrap" }}
              onClick={() => setOpen(open === s.k ? "" : s.k)}
            >
              <b style={{ fontSize: 18 }}>{country.toUpperCase()} · {shop}</b>
              <span>{s.list.length} letákov</span>
              <span>posledných 5: <b style={{ color: color(s.now) }}>{pct(s.now)}</b></span>
              {Number.isFinite(trend) && (
                <span style={{ color: trend >= 0 ? "#1f9d55" : "#c53030" }}>
                  {trend >= 0 ? "▲" : "▼"} {Math.abs(trend * 100).toFixed(1).replace(".", ",")} b. oproti predošlým 5
                </span>
              )}
              {s.now >= 0.97 && s.list.length >= 5 && <span title="5 letákov po sebe nad 97 %">✅ pripravený na samostatnosť</span>}
              <span style={{ marginLeft: "auto", color: "#888" }}>{open === s.k ? "▲" : "▼ detail"}</span>
            </div>
            {open === s.k && (
              <table style={{ width: "100%", marginTop: 10, borderCollapse: "collapse", fontSize: 14 }}>
                <thead>
                  <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
                    <th>Nahraté</th><th>Leták od</th><th>AI</th><th>Opravené</th><th>Zmazané</th><th>Pridané</th>
                    <th>z toho cena / gramáž / názov / zaradenie</th><th>Presnosť</th>
                  </tr>
                </thead>
                <tbody>
                  {s.list.map((r) => (
                    <tr key={r.id} style={{ borderBottom: "1px solid #f0f0f0" }}>
                      <td>{new Date(r.created_at).toLocaleString("sk-SK")}</td>
                      <td>{r.date_from}</td>
                      <td>{r.n_ai}</td>
                      <td>{r.n_edited}</td>
                      <td>{r.n_deleted}</td>
                      <td>{r.n_added}</td>
                      <td>{r.price} / {r.amount} / {r.name} / {r.placement}</td>
                      <td style={{ color: color(accuracy(r)), fontWeight: 600 }}>{pct(accuracy(r))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        );
      })}
    </main>
  );
}
