// ---------------------------------------------------------------------------
// Záznam odoslaných notifikácií do Supabase tabuľky `push_log` (7 dní).
// Nikdy nesmie zhodiť samotné odoslanie — všetky chyby sa ticho ignorujú.
// Tabuľku vytvára supabase/push_log_schema.sql.
// ---------------------------------------------------------------------------

const SUPABASE_URL =
  process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

const KEEP_DAYS = 7;

export type PushLogEntry = {
  source: "editor" | "flyer" | "scheduled";
  target: string;
  country?: string;
  type?: string;
  title?: string;
  body?: string;
  ok: boolean;
  recipients?: number;
  sent?: number;
  failed?: number;
  error?: string;
  message_id?: string;
};

const headers = () => ({
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  "Content-Type": "application/json",
  Prefer: "return=minimal",
});

export async function logPush(entry: PushLogEntry): Promise<void> {
  if (!SUPABASE_URL || !SERVICE_KEY) return;
  try {
    const row = {
      ...entry,
      title: entry.title?.slice(0, 200),
      body: entry.body?.slice(0, 500),
      error: entry.error?.slice(0, 500),
    };
    await fetch(`${SUPABASE_URL}/rest/v1/push_log`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(row),
    });
    // Upratanie: staršie ako 7 dní preč (tabuľka tak ostane drobná).
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString();
    await fetch(
      `${SUPABASE_URL}/rest/v1/push_log?created_at=lt.${encodeURIComponent(cutoff)}`,
      { method: "DELETE", headers: headers() },
    );
  } catch {
    /* záznam je len pomôcka */
  }
}

export async function readPushLog(limit = 100): Promise<unknown[]> {
  if (!SUPABASE_URL || !SERVICE_KEY) return [];
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/push_log?select=*&order=created_at.desc&limit=${limit}`,
    { headers: headers(), cache: "no-store" },
  );
  if (!res.ok) throw new Error(`push_log: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as unknown[];
}
