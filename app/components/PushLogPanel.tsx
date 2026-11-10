"use client";

import { useState } from "react";

type Row = {
  id: number;
  created_at: string;
  source: string;
  target: string;
  country: string | null;
  type: string | null;
  title: string | null;
  body: string | null;
  ok: boolean;
  recipients: number | null;
  sent: number | null;
  failed: number | null;
  error: string | null;
};

const SOURCE_LABEL: Record<string, string> = {
  editor: "Z editora",
  flyer: "Nový leták",
  scheduled: "Naplánovaná",
};

/// Posledné odoslané notifikácie (7 dní) — na dohľadanie „prišlo/neprišlo".
export default function PushLogPanel() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/push-log", { cache: "no-store" });
      const j = await res.json();
      if (!j.ok) throw new Error(j.error || "Chyba");
      setRows(j.rows as Row[]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-2xl border border-black/10 p-3">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) load();
        }}
        className="flex w-full items-center justify-between text-sm font-semibold"
      >
        <span>📜 Posledné odoslané (7 dní)</span>
        <span className="opacity-60">{open ? "▲" : "▼"}</span>
      </button>

      {open && (
        <div className="mt-2 space-y-2">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={load}
              className="rounded-lg border border-black/10 px-2 py-1 text-xs hover:border-black/30"
            >
              {loading ? "Načítavam…" : "Obnoviť"}
            </button>
          </div>
          {error && (
            <div className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-700">
              {error.includes("404") || error.includes("push_log")
                ? "Záznam ešte nie je zapnutý (v Supabase treba spustiť push_log_schema.sql)."
                : error}
            </div>
          )}
          {!loading && !error && rows.length === 0 && (
            <div className="text-xs opacity-60">Za posledných 7 dní nič.</div>
          )}
          {rows.map((r) => (
            <div
              key={r.id}
              className={`rounded-xl border px-3 py-2 ${
                r.ok
                  ? "border-black/10 bg-[var(--surface)]"
                  : "border-red-500/40 bg-red-500/10"
              }`}
            >
              <div className="flex flex-wrap items-center gap-x-2 text-xs opacity-70">
                <span>{new Date(r.created_at).toLocaleString("sk-SK")}</span>
                <span>· {SOURCE_LABEL[r.source] ?? r.source}</span>
                {r.country && <span>· {r.country.toUpperCase()}</span>}
                <span>· {r.target}</span>
                <span className={r.ok ? "text-green-700" : "text-red-700"}>
                  · {r.ok ? "odoslané ✅" : "chyba ❌"}
                </span>
              </div>
              <div className="truncate text-sm font-medium">
                {r.title || "(bez nadpisu)"}
              </div>
              {r.body && <div className="line-clamp-2 text-xs opacity-70">{r.body}</div>}
              {r.recipients !== null && (
                <div className="text-xs opacity-70">
                  Zariadení: {r.recipients} · prijal Firebase: {r.sent ?? 0}
                  {r.failed ? ` · neprijal: ${r.failed}` : ""}
                </div>
              )}
              {r.error && <div className="text-xs text-red-700">{r.error}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
