// FILE: api/preorder/sync-orders.ts
// After pre-order finalisation, writes each player's allocated jersey number
// to the Shopify order as note_attributes so it appears on the packing slip.
// Single child:    "Jersey # - Sophie Test: 10"
// Multi-child:     one note_attribute per child, each clearly labelled
// POST { orders: [{shopifyOrderId, shopifyLineItemId, jerseyNumber, firstName, lastName}] }
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createClient } from "@supabase/supabase-js";

export const maxDuration = 60;

const SHOPIFY_API_VERSION = "2024-01";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL ?? "";
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  const STORE_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN ?? "";
  const ADMIN_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN ?? "";

  if (!SUPABASE_URL || !SERVICE_KEY) {
    return res.status(500).json({ ok: false, error: "Supabase not configured" });
  }
  if (!STORE_DOMAIN || !ADMIN_TOKEN) {
    return res.status(500).json({ ok: false, error: "Shopify not configured — set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_TOKEN in Vercel env" });
  }

  // Verify caller is an authenticated admin
  const supabase = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
  const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return res.status(401).json({ ok: false, error: "Unauthorized" });

  const { data: { user } } = await supabase.auth.getUser(token);
  if (!user) return res.status(401).json({ ok: false, error: "Unauthorized" });

  const { data: adminRow } = await supabase
    .from("admin_users")
    .select("user_id")
    .eq("user_id", user.id)
    .maybeSingle();
  if (!adminRow) return res.status(403).json({ ok: false, error: "Admin access required" });

  // Parse body
  const body = req.body ?? {};
  const raw: Array<{ shopifyOrderId: string; shopifyLineItemId: string; jerseyNumber: number; jerseyNumberDisplay?: string | null; firstName: string; lastName: string; jerseyName?: string | null }> =
    Array.isArray(body.orders) ? body.orders : [];

  if (raw.length === 0) {
    return res.status(200).json({ ok: true, updated: 0, errors: [] });
  }

  // Group by shopifyOrderId — one PUT per order even when a parent bought for two kids
  const grouped = new Map<string, Array<{ jerseyNumber: number; jerseyNumberDisplay: string | null; firstName: string; lastName: string; jerseyName: string | null }>>();
  for (const o of raw) {
    const orderId = String(o.shopifyOrderId ?? "").trim();
    if (!orderId) continue;
    if (!grouped.has(orderId)) grouped.set(orderId, []);
    grouped.get(orderId)!.push({
      jerseyNumber: Number(o.jerseyNumber),
      jerseyNumberDisplay: o.jerseyNumberDisplay ? String(o.jerseyNumberDisplay).trim() : null,
      firstName: String(o.firstName ?? "").trim(),
      lastName: String(o.lastName ?? "").trim(),
      jerseyName: o.jerseyName ? String(o.jerseyName).trim() : null,
    });
  }

  let updated = 0;
  const errors: string[] = [];
  const baseUrl = `https://${STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}`;
  const headers = { "Content-Type": "application/json", "X-Shopify-Access-Token": ADMIN_TOKEN };
  const startedAt = Date.now();
  const entries = Array.from(grouped.entries());

  // One order at a time: Shopify's REST allowance is a 40-call bucket that refills at 2 a second.
  // Sending a whole club at once (65 Northside orders, 16 Dec 2026) used it up on the reads, so
  // every write came back 429 and no order got its number. The page now also sends in groups.
  for (let i = 0; i < entries.length; i++) {
    const [shopifyOrderId, players] = entries[i];
    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      for (const [id] of entries.slice(i)) errors.push(`Order ${id}: not sent (time limit), press Re-sync Shopify Orders`);
      break;
    }
    try {
      // GET existing order note so we can keep it rather than overwrite
      const getResp = await shopifyFetch(`${baseUrl}/orders/${shopifyOrderId}.json?fields=id,note`, { headers });
      if (!getResp.ok) {
        const text = await getResp.text().catch(() => getResp.statusText);
        throw new Error(`Order ${shopifyOrderId} GET: HTTP ${getResp.status} — ${text.slice(0, 200)}`);
      }
      const { order: existingOrder } = await getResp.json() as { order: { id: number; note: string | null } };
      const newNote = buildOrderNote(existingOrder.note, players);
      if (newNote === (existingOrder.note ?? "").trim()) { updated++; continue; } // already says this

      const putResp = await shopifyFetch(`${baseUrl}/orders/${shopifyOrderId}.json`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ order: { id: Number(shopifyOrderId), note: newNote } }),
      });
      if (!putResp.ok) {
        const text = await putResp.text().catch(() => putResp.statusText);
        throw new Error(`Order ${shopifyOrderId} PUT: HTTP ${putResp.status} — ${text.slice(0, 200)}`);
      }
      updated++;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "unknown error";
      console.error("[sync-orders]", msg);
      errors.push(msg);
    }
  }

  return res.status(200).json({ ok: true, updated, errors });
}

/** Stop starting new orders after this long, so the function answers before Vercel's 60 s limit. */
const TIME_BUDGET_MS = 45_000;

type NotePlayer = { jerseyNumber: number; jerseyNumberDisplay: string | null; firstName: string; lastName: string; jerseyName: string | null };

/**
 * The order note with this order's jersey numbers in it. Whatever else is in the note is kept;
 * an earlier "JERSEY ALLOCATIONS:" block (from a previous sync or re-sync) is replaced rather
 * than repeated, so pressing Re-sync again never doubles it up.
 */
export function buildOrderNote(existingNote: string | null, players: NotePlayer[]): string {
  // Pre-allocated mode supplies a confirmed jersey name (last name only);
  // FCFS mode uses the full first+last name from the order.
  const allocationLines = players
    .map(p => {
      const displayName = p.jerseyName ? p.jerseyName : `${p.firstName} ${p.lastName}`;
      return `${displayName} — Jersey #${p.jerseyNumberDisplay ?? p.jerseyNumber}`;
    })
    .join("\n");
  const allocationBlock = `JERSEY ALLOCATIONS:\n${allocationLines}`;

  // Drop any earlier allocation block: the marker line and the lines under it, up to a blank line.
  const kept = (existingNote ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/(^|\n)JERSEY ALLOCATIONS:\n(?:[^\n]+(?:\n|$))*/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return kept ? `${kept}\n\n${allocationBlock}` : allocationBlock;
}

/** fetch() that waits and tries again (up to 6 times) when Shopify answers 429 Too Many Requests. */
async function shopifyFetch(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(url, init);
    if (resp.status !== 429 || attempt >= 5) return resp;
    const retryAfter = Number(resp.headers.get("Retry-After"));
    await new Promise(r => setTimeout(r, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * (attempt + 1)));
  }
}
