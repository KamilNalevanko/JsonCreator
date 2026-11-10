import { NextResponse } from "next/server";
import { readPushLog } from "../_lib/push-log";

// Posledné odoslané notifikácie (7 dní) pre okno Notifikácie v editore.
export async function GET() {
  try {
    const rows = await readPushLog(150);
    return NextResponse.json({ ok: true, rows });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}
