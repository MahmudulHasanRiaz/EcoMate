import { NextResponse } from "next/server";
// Core order endpoint stub: price/stock/idempotency authority is the Rust
// backend in production; the spike proves the theme->core contract shape.
const seen = new Map<string, string>();
export async function POST(req: Request) {
  const body = await req.json();
  const key = String(body.idempotencyKey ?? "");
  if (!key) return NextResponse.json({ error: "idempotencyKey required" }, { status: 400 });
  if (!seen.has(key)) seen.set(key, `spike-${seen.size + 1}`);
  return NextResponse.json({ orderId: seen.get(key) });
}
