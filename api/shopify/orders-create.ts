// FILE: api/shopify/orders-create.ts
// Canonical Shopify order webhook (orders/create). Supersedes orders-paid.ts
// and supabase/functions/shopify-order-created — do not register those.
//
// Responsibilities:
//  1. Verify Shopify HMAC signature (raw body)
//  2. For each line item carrying a reservation id: mark the pending
//     allocation purchased, ensure inventory is Allocated, attach order info
//  3. Handle edge cases (expired hold, missing inventory) as "reconciled"
//     and log everything to webhook_events for the admin to review
import type { VercelRequest, VercelResponse } from "@vercel/node";
import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";

// Vercel must NOT pre-parse the body — we need the raw bytes for HMAC verification.
// Without this, Vercel consumes the stream and rawBody reads as "", breaking HMAC.
export const config = {
  api: {
    bodyParser: false,
  },
};

type ShopifyLineItem = {
  id?: number | string;
  product_id?: number | string;
  quantity?: number;
  properties?: any;
  variant_title?: string;
};

type ShopifyAddress = {
  first_name?: string;
  last_name?: string;
};

type ShopifyCustomer = {
  id?: number | string;
  first_name?: string;
  last_name?: string;
  email?: string;
};

type ShopifyOrderPayload = {
  id?: number | string;
  name?: string;
  order_number?: number | string;
  line_items?: ShopifyLineItem[];
  customer?: ShopifyCustomer;
  shipping_address?: ShopifyAddress;
  billing_address?: ShopifyAddress;
  note_attributes?: Array<{ name?: string; value?: string }>;
};

function readRawBody(req: VercelRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  try {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ab.length !== bb.length) return false;
    return crypto.timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

function verifyShopifyHmac(rawBody: string, hmacHeader: string | undefined, secret: string): boolean {
  if (!hmacHeader) return false;
  const digest = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
  return timingSafeEqual(digest, hmacHeader);
}

function normalizeKey(s: any): string {
  return String(s ?? "").trim().toLowerCase().replace(/[\s_]+/g, " ");
}

// Tolerant property extraction: accepts "Reservation ID", "H2H Reservation ID",
// "h2h_pending_allocation_id", "Pending Allocation ID", and array/object shapes.
function extractProperties(props: any): { reservationId: string; jerseyNumber: string } {
  let reservationId = "";
  let jerseyNumber = "";

  const consider = (rawName: any, rawValue: any) => {
    const name = normalizeKey(rawName);
    if (!name) return;
    const value = String(rawValue ?? "").trim();

    if (!reservationId && (name.includes("reservation") || name.includes("pending allocation"))) {
      reservationId = value;
    }
    if (!jerseyNumber && name.includes("jersey") && name.includes("number")) {
      jerseyNumber = value;
    }
  };

  if (Array.isArray(props)) {
    for (const p of props) consider((p as any)?.name ?? (p as any)?.key, (p as any)?.value);
  } else if (props && typeof props === "object") {
    for (const [k, v] of Object.entries(props)) consider(k, v);
  }

  return { reservationId, jerseyNumber };
}

function extractPreorderProperties(props: any): {
  isPreorder: boolean; pref1: number | null; pref2: number | null; pref3: number | null;
  anyNumber: boolean; claimedCurrent: number | null;
  firstName: string; lastName: string; yob: number | null;
  ageGroup: string | null; clubId: string; size: string; gender: string | null;
  jerseyName: string | null;
} {
  const get = (key: string): string => {
    if (Array.isArray(props)) {
      const p = props.find((p: any) => normalizeKey(p?.name ?? p?.key) === normalizeKey(key));
      return String(p?.value ?? "").trim();
    }
    if (props && typeof props === "object") return String(props[key] ?? "").trim();
    return "";
  };
  const toInt = (s: string): number | null => {
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) && Number.isInteger(n) ? n : null;
  };
  return {
    isPreorder: get("_h2h_preorder_mode") === "true",
    pref1: toInt(get("_h2h_pref_1")),
    pref2: toInt(get("_h2h_pref_2")),
    pref3: toInt(get("_h2h_pref_3")),
    anyNumber: get("_h2h_any_number") === "true",
    claimedCurrent: toInt(get("_h2h_claimed_current")),
    firstName: get("_h2h_first_name"),
    lastName: get("_h2h_last_name"),
    yob: toInt(get("_h2h_yob")),
    ageGroup: get("_h2h_age_group") || null,
    clubId: get("_h2h_club_id"),
    size: get("_h2h_size"),
    gender: get("_h2h_gender") || null,
    jerseyName: get("_h2h_jersey_name") || null,
  };
}

function extractPreallocatedProperties(props: any): {
  preorderRequestId: string; jerseyNumber: string; jerseyName: string;
} {
  const get = (key: string): string => {
    if (Array.isArray(props)) {
      const p = props.find((p: any) => normalizeKey(p?.name ?? p?.key) === normalizeKey(key));
      return String(p?.value ?? "").trim();
    }
    if (props && typeof props === "object") return String(props[key] ?? "").trim();
    return "";
  };
  return {
    preorderRequestId: get("_h2h_preorder_request_id"),
    jerseyNumber: get("_h2h_prealloc_jersey_number"),
    jerseyName: get("_h2h_prealloc_jersey_name"),
  };
}

async function writeOrderNotePreallocated(
  orderId: string,
  jerseyNumber: string,
  jerseyName: string
): Promise<void> {
  if (!process.env.SHOPIFY_ADMIN_TOKEN || !process.env.SHOPIFY_STORE_DOMAIN) return;
  const displayName = jerseyName || "Unknown";
  const allocationBlock = `JERSEY ALLOCATIONS:\n${displayName} — Jersey #${jerseyNumber || "TBC"}`;
  const getResp = await shopifyAdminFetch(`orders/${orderId}.json?fields=id,note`);
  if (!getResp.ok) return;
  const { order: existingOrder } = await getResp.json() as { order: { id: number; note: string | null } };
  const existingNote = (existingOrder.note ?? "").trim();
  const newNote = existingNote ? `${existingNote}\n\n${allocationBlock}` : allocationBlock;
  await shopifyAdminFetch(`orders/${orderId}.json`, {
    method: "PUT",
    body: JSON.stringify({ order: { id: Number(orderId), note: newNote } }),
  });
}

// ── Safety net: sales that bypassed the allocator ───────────────────────────
// Clubs with widget_config.require_widget = true must never get a silent sale. If a line for
// one of their mapped products arrives with no allocator data, it is recorded as an 'unmatched'
// pre-order row (so it appears in Pre-Order Manager with the order attached) and the Shopify
// order is flagged. The storefront script (public/widget.js, GUARDED_PRODUCT_IDS) is what
// prevents this; this is what catches anything that gets past it (script blocked, direct API calls).
function propertyValue(props: any, key: string | null | undefined): string {
  if (!key) return "";
  const want = normalizeKey(key);
  if (Array.isArray(props)) {
    const p = props.find((p: any) => normalizeKey(p?.name ?? p?.key) === want);
    return String(p?.value ?? "").trim();
  }
  if (props && typeof props === "object") {
    for (const [k, v] of Object.entries(props)) {
      if (normalizeKey(k) === want) return String(v ?? "").trim();
    }
  }
  return "";
}

async function writeOrderNoteUnallocated(orderId: string, units: number): Promise<void> {
  if (!process.env.SHOPIFY_ADMIN_TOKEN || !process.env.SHOPIFY_STORE_DOMAIN) return;
  const marker = "NO JERSEY ALLOCATION";
  const block = `⚠️ ${marker}: ${units} pack${units === 1 ? "" : "s"} in this order ${units === 1 ? "was" : "were"} bought without the player name/number step. Check Pre-Order Manager (Unmatched) before this order is produced.`;
  const getResp = await shopifyAdminFetch(`orders/${orderId}.json?fields=id,note`);
  if (!getResp.ok) return;
  const { order: existingOrder } = await getResp.json() as { order: { id: number; note: string | null } };
  const existingNote = (existingOrder.note ?? "").trim();
  if (existingNote.includes(marker)) return; // webhook retry
  const newNote = existingNote ? `${existingNote}\n\n${block}` : block;
  await shopifyAdminFetch(`orders/${orderId}.json`, {
    method: "PUT",
    body: JSON.stringify({ order: { id: Number(orderId), note: newNote } }),
  });
}

// ── Size check: a reserved number is held in ONE size ─────────────────────────
// Wolves H2H2413715 (13 Nov 2026): 5XS #10 was reserved, the size was switched to 4XS before Add
// to Cart, and the order bought a 4XS "#10" that didn't exist. The storefront now drops the
// reservation when the size changes; a line that still arrives in another size is corrected
// here when it can be (resolveSizeMismatch) and flagged on the order when it can't.
function sizeKey(s: string | null | undefined): string {
  const t = String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const half = t.length % 2 === 0 ? t.slice(0, t.length / 2) : "";
  return half && half + half === t ? half : t;
}

// True only when both sizes are known and differ. A variant title with several options
// ("Mens / L") matches when any option equals the reserved size.
export function boughtSizeDiffers(
  reservedSize: string | null | undefined,
  variantTitle: string | null | undefined
): boolean {
  const want = sizeKey(reservedSize);
  const title = String(variantTitle ?? "").trim();
  if (!want || !title || title.toLowerCase() === "default title") return false;
  return !title.split(" / ").some((part) => sizeKey(part) === want);
}

export type SizeMismatchOutcome =
  | { outcome: "swapped"; boughtSize: string; newInventoryId: string; oldReleased: boolean }
  | { outcome: "made_to_order"; boughtSize: string }
  | { outcome: "flagged"; boughtSize: string };

// A reserved line was bought in another size (agreed with Jarrad 2026-11-16):
//  - stock: give them the SAME number in the size they paid for when one is free (same number,
//    so it can't create a clash). The held jersey goes back on sale, but only while the hold is
//    still live: after expiry it may already be someone else's. Updates `pending` in place so the
//    rest of the order processing records the size bought.
//  - made-to-order: nothing to swap, the jersey is made in the size ordered; the record takes it.
//  - otherwise (that number isn't free in that size): flagged for a person, nothing changed.
export async function resolveSizeMismatch(args: {
  supabase: any;
  pending: any;
  reservationId: string;
  boughtSizeRaw: string;
  nowIso: string;
}): Promise<SizeMismatchOutcome> {
  const { supabase, pending, reservationId, nowIso } = args;
  const parts = String(args.boughtSizeRaw ?? "").split(" / ").map((p) => p.trim()).filter(Boolean);
  const boughtRaw = parts.join(" / ");
  const clubId = String(pending.club_id ?? "");
  const oldInvId = String(pending.inventory_id ?? "");
  const oldSize = String(pending.size ?? "");

  let oldInv: { id: string; status: string } | null = null;
  if (oldInvId) {
    const { data } = await supabase.from("inventory").select("id, status").eq("id", oldInvId).maybeSingle();
    oldInv = (data as any) ?? null;
  }

  if (oldInv?.status === "Pending") {
    let label = parts.length === 1 ? parts[0] : boughtRaw;
    if (parts.length > 1) {
      const { data: sizes } = await supabase.from("club_sizes").select("size_label").eq("club_id", clubId);
      const hit = ((sizes ?? []) as any[]).find((s) => parts.some((p) => sizeKey(p) === sizeKey(s.size_label)));
      if (hit) label = hit.size_label;
    }
    await supabase.from("pending_allocations").update({ size: label }).eq("id", reservationId);
    pending.size = label;
    return { outcome: "made_to_order", boughtSize: label };
  }

  let q = supabase
    .from("inventory")
    .select("id, size, status, product_type")
    .eq("club_id", clubId)
    .eq("jersey_number", Number(pending.jersey_number))
    .eq("status", "Available");
  if (pending.product_type) q = q.eq("product_type", pending.product_type);
  const { data: free } = await q;
  const candidates = ((free ?? []) as any[]).filter((r) => parts.some((p) => sizeKey(p) === sizeKey(r.size)));

  for (const cand of candidates) {
    const { data: claimed } = await supabase
      .from("inventory")
      .update({ status: "Allocated", allocation_date: nowIso })
      .eq("id", cand.id)
      .eq("status", "Available")
      .select("id");
    if (!claimed || claimed.length === 0) continue; // taken a moment ago: try the next one

    let oldReleased = false;
    if (oldInv && oldInv.status === "Allocated" && pending.status === "reserved") {
      const { data: freed } = await supabase
        .from("inventory")
        .update({ status: "Available", allocation_date: null, allocated_player_id: null, return_date_due: null })
        .eq("id", oldInv.id)
        .eq("status", "Allocated")
        .select("id");
      oldReleased = !!freed && freed.length > 0;
    }

    await supabase.from("pending_allocations").update({ inventory_id: cand.id, size: cand.size }).eq("id", reservationId);
    await supabase.from("allocations").insert({
      allocation_type: "swap",
      club_id: clubId,
      jersey_number: Number(pending.jersey_number),
      size: cand.size,
      previous_jersey_number: Number(pending.jersey_number),
      previous_size: oldSize,
      product_type: cand.product_type ?? pending.product_type ?? "default",
      note: `Size corrected at checkout: #${pending.jersey_number} reserved in ${oldSize}, ${cand.size} bought` +
        (oldReleased ? ` - ${oldSize} #${pending.jersey_number} returned to stock` : ""),
    });

    pending.inventory_id = cand.id;
    pending.size = cand.size;
    return { outcome: "swapped", boughtSize: cand.size, newInventoryId: cand.id, oldReleased };
  }

  return { outcome: "flagged", boughtSize: boughtRaw };
}

async function writeOrderNoteSizeMismatch(
  orderId: string,
  jerseyNumber: number | string,
  reservedSize: string,
  boughtSize: string,
  playerName: string,
  corrected: boolean,
  oldReleased: boolean
): Promise<void> {
  if (!process.env.SHOPIFY_ADMIN_TOKEN || !process.env.SHOPIFY_STORE_DOMAIN) return;
  const marker = corrected ? `SIZE CORRECTED #${jerseyNumber}` : `SIZE MISMATCH #${jerseyNumber}`;
  const who = playerName ? ` (${playerName})` : "";
  const block = corrected
    ? `✅ ${marker}${who}: this number was reserved in size ${reservedSize}, but ${boughtSize} was ordered, so ${boughtSize} #${jerseyNumber} was allocated automatically` +
      (oldReleased ? ` and ${reservedSize} #${jerseyNumber} went back on sale` : "") +
      `. Pack ${boughtSize} #${jerseyNumber}.`
    : `⚠️ ${marker}${who}: this number was reserved in size ${reservedSize}, but the jersey ordered is ${boughtSize}, and #${jerseyNumber} isn't in stock in ${boughtSize}. Choose a number with the customer before packing.`;
  const getResp = await shopifyAdminFetch(`orders/${orderId}.json?fields=id,note`);
  if (!getResp.ok) return;
  const { order: existingOrder } = await getResp.json() as { order: { id: number; note: string | null } };
  const existingNote = (existingOrder.note ?? "").trim();
  if (existingNote.includes(marker)) return; // webhook retry
  const newNote = existingNote ? `${existingNote}\n\n${block}` : block;
  await shopifyAdminFetch(`orders/${orderId}.json`, {
    method: "PUT",
    body: JSON.stringify({ order: { id: Number(orderId), note: newNote } }),
  });
}

// A confirmed returning player's purchase updates their own profile, except when they keep their
// current jersey and buy a different number (a second jersey, e.g. playing up): that gets its
// own profile for the team it was bought for.
export function purchaseUpdatesOwnProfile(
  keepExisting: boolean | null,
  newNumber: number | null,
  ownNumber: number | null
): boolean {
  return keepExisting !== true || newNumber === ownNumber;
}

// `skipUnits`: units already accounted for by the cart-attribute fallback (0 or 1).
// Returns how many units were flagged.
export async function flagUnallocatedLines(args: {
  supabase: any;
  payload: ShopifyOrderPayload;
  lineItems: ShopifyLineItem[];
  orderId: string;
  orderNumber: string;
  nowIso: string;
  skipUnits: number;
}): Promise<number> {
  const { supabase, payload, lineItems, orderId, orderNumber, nowIso } = args;
  let skipUnits = args.skipUnits;

  // Lines that carry no allocator data of any kind.
  const candidates = lineItems.filter((li) => {
    if (li?.product_id == null) return false;
    if (extractPreallocatedProperties(li.properties).preorderRequestId) return false;
    if (extractPreorderProperties(li.properties).isPreorder) return false;
    if (extractProperties(li.properties).reservationId) return false;
    return true;
  });
  if (candidates.length === 0) return 0;

  const productIds = [...new Set(candidates.map((li) => String(li.product_id)))];
  const { data: mapRows, error: mapErr } = await supabase
    .from("shopify_product_club_map")
    .select("shopify_product_id, club_id, product_type, bundle_jersey_property")
    .in("shopify_product_id", productIds);
  if (mapErr || !mapRows || mapRows.length === 0) return 0;

  const clubIds = [...new Set((mapRows as any[]).map((r) => r.club_id))];
  const { data: clubRows } = await supabase
    .from("clubs")
    .select("id, name, active_preorder_season, widget_config")
    .in("id", clubIds);
  const guardedClubs = new Map<string, any>();
  for (const c of (clubRows ?? []) as any[]) {
    if (c?.widget_config?.require_widget === true) guardedClubs.set(c.id, c);
  }
  if (guardedClubs.size === 0) return 0;

  const buyer = payload.customer?.first_name || payload.customer?.last_name
    ? payload.customer
    : (payload.shipping_address ?? payload.billing_address ?? {});
  const buyerFirst = String(buyer?.first_name ?? "").trim() || "Unknown";
  const buyerLast = String(buyer?.last_name ?? "").trim() || "Unknown";

  let flagged = 0;
  for (const li of candidates) {
    const map = (mapRows as any[]).find((r) => String(r.shopify_product_id) === String(li.product_id));
    const club = map ? guardedClubs.get(map.club_id) : null;
    if (!map || !club) continue;

    let need = Math.max(1, Math.min(10, Number(li.quantity ?? 1) || 1));
    if (skipUnits > 0) {
      const s = Math.min(skipUnits, need);
      need -= s;
      skipUnits -= s;
    }
    if (need <= 0) continue;

    const lineItemId = li?.id != null ? String(li.id) : "";
    if (lineItemId) {
      // Idempotency: Shopify retries webhooks.
      const { count } = await supabase
        .from("preorder_requests")
        .select("id", { count: "exact", head: true })
        .eq("club_id", club.id)
        .eq("shopify_order_id", orderId)
        .eq("shopify_line_item_id", lineItemId)
        .eq("status", "unmatched");
      need -= count ?? 0;
      if (need <= 0) continue;
    }

    const size = propertyValue(li.properties, map.bundle_jersey_property) || String(li.variant_title ?? "").trim() || "Unknown";

    if (!club.active_preorder_season) {
      await logEvent(supabase, {
        order_id: orderId, order_number: orderNumber, level: "error",
        message: "Allocator bypass: club has no active pre-order season, so no unmatched row could be created",
        meta: { clubId: club.id, productId: String(li.product_id), units: need },
      });
      flagged += need;
      continue;
    }

    const rows = Array.from({ length: need }, () => ({
      club_id: club.id,
      season: club.active_preorder_season,
      product_type: map.product_type ?? null,
      first_name: buyerFirst,
      last_name: buyerLast,
      year_of_birth: null,
      size,
      jersey_name: null,
      status: "unmatched",
      assigned_number: null,
      any_number: false,
      pref_1: null,
      pref_2: null,
      pref_3: null,
      shopify_order_id: orderId,
      shopify_line_item_id: lineItemId || null,
      shopify_product_id: String(li.product_id),
      order_number: orderNumber || null,
      paid_at: nowIso,
    }));
    const { error: insErr } = await supabase.from("preorder_requests").insert(rows);
    await logEvent(supabase, {
      order_id: orderId, order_number: orderNumber,
      level: insErr ? "error" : "warn",
      message: insErr
        ? "Allocator bypass: failed to record unmatched row"
        : "Allocator bypass: sale arrived with no allocator data — recorded as unmatched",
      meta: { club: club.name, productId: String(li.product_id), units: need, size, buyer: `${buyerFirst} ${buyerLast}`, detail: insErr?.message ?? null },
    });
    flagged += need;
  }

  if (flagged > 0) {
    try { await writeOrderNoteUnallocated(orderId, flagged); } catch { /* note is best-effort */ }
  }
  return flagged;
}

// ── Shopify inventory sync helper ───────────────────────────────────────────
// Reads Available jersey counts per size from our inventory table and pushes
// them to Shopify variant stock levels. Called after each confirmed stock-mode
// order so the Shopify storefront always reflects real available stock.
// Errors are logged but never throw — they must not affect the webhook response.
const SHOPIFY_API_VERSION_SYNC = "2024-01";

function shopifyAdminFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const domain = process.env.SHOPIFY_STORE_DOMAIN ?? "";
  const token = process.env.SHOPIFY_ADMIN_TOKEN ?? "";
  return fetch(`https://${domain}/admin/api/${SHOPIFY_API_VERSION_SYNC}/${path}`, {
    ...options,
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });
}

async function syncClubToShopify(supabase: any, clubId: string): Promise<void> {
  if (!process.env.SHOPIFY_ADMIN_TOKEN || !process.env.SHOPIFY_STORE_DOMAIN) return;

  const { data: mappings } = await supabase
    .from("shopify_product_club_map")
    .select("shopify_product_id, product_type")
    .eq("club_id", clubId)
    .or("widget_mode.is.null,widget_mode.neq.retain_only");
  if (!mappings || mappings.length === 0) return;

  const { data: inv } = await supabase
    .from("inventory")
    .select("size, product_type")
    .eq("club_id", clubId)
    .eq("status", "Available");

  const countsByProductType: Record<string, Record<string, number>> = {};
  for (const row of inv ?? []) {
    const pt = String((row as any).product_type || "default") || "default";
    const size = String((row as any).size || "").trim();
    if (!size) continue;
    countsByProductType[pt] ??= {};
    countsByProductType[pt][size] = (countsByProductType[pt][size] ?? 0) + 1;
  }

  const locRes = await shopifyAdminFetch("locations.json");
  if (!locRes.ok) return;
  const { locations } = await locRes.json() as { locations: { id: number; active: boolean }[] };
  const location = locations.find(l => l.active) ?? locations[0];
  if (!location) return;

  for (const m of mappings as { shopify_product_id: string; product_type: string }[]) {
    const counts = countsByProductType[m.product_type || "default"] ?? {};
    const varRes = await shopifyAdminFetch(`products/${m.shopify_product_id}/variants.json?limit=250`);
    if (!varRes.ok) continue;
    const { variants } = await varRes.json() as { variants: { title: string; inventory_item_id: number }[] };
    for (const v of variants) {
      await shopifyAdminFetch("inventory_levels/set.json", {
        method: "POST",
        body: JSON.stringify({
          location_id: location.id,
          inventory_item_id: v.inventory_item_id,
          available: counts[v.title.trim()] ?? 0,
        }),
      });
    }
  }
}
// ────────────────────────────────────────────────────────────────────────────

async function logEvent(supabase: any, event: {
  order_id?: string | null;
  order_number?: string | null;
  reservation_id?: string | null;
  level?: "info" | "warn" | "error";
  message: string;
  meta?: any;
}) {
  try {
    await supabase.from("webhook_events").insert({
      topic: "orders/create",
      order_id: event.order_id ?? null,
      order_number: event.order_number ?? null,
      reservation_id: event.reservation_id ?? null,
      level: event.level ?? "info",
      message: event.message,
      meta: event.meta ?? null,
    });
  } catch {
    // logging must never break webhook processing
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL || "";
  const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  // Accept either env var name (earlier versions used both)
  const SHOPIFY_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_APP_SECRET || "";

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SHOPIFY_SECRET) {
    return res.status(500).json({ ok: false, error: "Server not configured" });
  }

  let rawBody = "";
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(400).json({ ok: false, error: "Failed to read request body." });
  }

  const hmacHeader = (req.headers["x-shopify-hmac-sha256"] as string | undefined) ?? undefined;
  if (!verifyShopifyHmac(rawBody, hmacHeader, SHOPIFY_SECRET)) {
    return res.status(401).json({ ok: false, error: "Invalid webhook signature." });
  }

  let payload: ShopifyOrderPayload | null = null;
  try {
    payload = JSON.parse(rawBody) as ShopifyOrderPayload;
  } catch {
    return res.status(400).json({ ok: false, error: "Invalid JSON." });
  }

  const orderId = payload?.id != null ? String(payload.id) : "";
  const orderNumber =
    payload?.name != null ? String(payload.name).replace(/^#/, "")
    : payload?.order_number != null ? String(payload.order_number) : "";
  const lineItems = Array.isArray(payload?.line_items) ? payload!.line_items! : [];

  // Shopify buyer name — captured for audit trail (fraud/abuse retrospective lookup)
  const shopifyBuyerName =
    [payload?.customer?.first_name, payload?.customer?.last_name]
      .filter(Boolean)
      .join(" ")
      .trim() || null;

  if (!orderId) {
    return res.status(200).json({ ok: true, processed: 0, note: "No order id in payload." });
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const nowIso = new Date().toISOString();
  let processed = 0;
  const issues: any[] = [];
  const syncClubIds = new Set<string>(); // clubs with confirmed stock-mode orders → sync to Shopify after loop

  for (const li of lineItems) {
    // Pre-allocated: player confirmed size+jersey name before checkout; write order note now.
    const preallocProps = extractPreallocatedProperties(li.properties);
    if (preallocProps.preorderRequestId) {
      try {
        const { error: paErr } = await supabase
          .from("preorder_requests")
          .update({
            shopify_order_id: orderId,
            shopify_line_item_id: li?.id != null ? String(li.id) : null,
            order_number: orderNumber || null,
            paid_at: nowIso,
          })
          .eq("id", preallocProps.preorderRequestId);
        if (paErr) {
          await logEvent(supabase, { order_id: orderId, order_number: orderNumber, level: "error", message: "Failed to update pre-allocated preorder_request with order info", meta: { detail: paErr.message, preorderRequestId: preallocProps.preorderRequestId } });
        } else {
          processed += 1;
          await writeOrderNotePreallocated(orderId, preallocProps.jerseyNumber, preallocProps.jerseyName);
          await logEvent(supabase, { order_id: orderId, order_number: orderNumber, level: "info", message: "Pre-allocated order note written", meta: { preorderRequestId: preallocProps.preorderRequestId, jerseyNumber: preallocProps.jerseyNumber, jerseyName: preallocProps.jerseyName } });
        }
      } catch (e: any) {
        await logEvent(supabase, { order_id: orderId, order_number: orderNumber, level: "error", message: "Exception processing pre-allocated order", meta: { detail: e?.message ?? String(e), preorderRequestId: preallocProps.preorderRequestId } });
      }
      continue;
    }

    // Pre-order: detect before the reservation check
    const preorderProps = extractPreorderProperties(li.properties);
    if (preorderProps.isPreorder) {
      if (!preorderProps.clubId || !preorderProps.firstName || !preorderProps.lastName || !preorderProps.yob) {
        await logEvent(supabase, {
          order_id: orderId, order_number: orderNumber, level: "error",
          message: "Pre-order line item missing required fields", meta: { preorderProps },
        });
        continue;
      }
      try {
        // Look up the product type (mens/womens/default) from the Shopify product mapping, so the
        // Pre-Order Manager can tell a men's order from a women's one and finalise creates inventory
        // in the right stock pool. (It read a column that doesn't exist until 2026-12-09, so every
        // earlier FCFS request has it blank: harmless for one-product clubs, not for Northside Wizards.)
        let preorderProductType: string | null = null;
        const lineProductId = li.product_id != null ? String(li.product_id) : null;
        if (lineProductId) {
          const { data: mapRow } = await supabase
            .from("shopify_product_club_map")
            .select("product_type")
            .eq("shopify_product_id", lineProductId)
            .maybeSingle();
          preorderProductType = (mapRow as any)?.product_type ?? null;
        }
        // The widget asks gender only when the club turns that question on. Otherwise a men's or
        // women's product says it, and the manager's Gender column shows it.
        const preorderGender =
          preorderProps.gender ??
          (preorderProductType === "mens" ? "Male" : preorderProductType === "womens" ? "Female" : null);

        // Look up the club's active preorder season so requests are correctly bucketed.
        const { data: clubRow } = await supabase
          .from("clubs")
          .select("active_preorder_season")
          .eq("id", preorderProps.clubId)
          .maybeSingle();
        const activeSeason = (clubRow as any)?.active_preorder_season ?? null;

        const { error: poErr } = await supabase.from("preorder_requests").insert({
          club_id: preorderProps.clubId,
          first_name: preorderProps.firstName,
          last_name: preorderProps.lastName,
          year_of_birth: preorderProps.yob,
          size: preorderProps.size || "Unknown",
          age_group: preorderProps.ageGroup,
          pref_1: preorderProps.pref1,
          pref_2: preorderProps.pref2,
          pref_3: preorderProps.pref3,
          any_number: preorderProps.anyNumber,
          claimed_current: preorderProps.claimedCurrent,
          gender: preorderGender,
          jersey_name: preorderProps.jerseyName || null,
          product_type: preorderProductType,
          season: activeSeason,
          shopify_order_id: orderId,
          shopify_line_item_id: li?.id != null ? String(li.id) : null,
          order_number: orderNumber || null,
          paid_at: nowIso,
          status: "pending",
        });
        if (poErr) {
          await logEvent(supabase, { order_id: orderId, order_number: orderNumber, level: "error", message: "Failed to insert preorder_request", meta: { detail: poErr.message } });
        } else {
          processed += 1;
          await logEvent(supabase, { order_id: orderId, order_number: orderNumber, level: "info", message: "Pre-order preference recorded", meta: { clubId: preorderProps.clubId, name: `${preorderProps.firstName} ${preorderProps.lastName}` } });
        }
      } catch (e: any) {
        await logEvent(supabase, { order_id: orderId, order_number: orderNumber, level: "error", message: "Exception writing preorder_request", meta: { detail: e?.message ?? String(e) } });
      }
      continue; // don't fall through to reservation logic
    }

    const { reservationId, jerseyNumber } = extractProperties(li.properties);
    if (!reservationId) continue; // not a jersey item

    const lineItemId = li?.id != null ? String(li.id) : null;
    const qty = Number(li?.quantity ?? 1);

    if (Number.isFinite(qty) && qty > 1) {
      issues.push({ reservationId, issue: "Quantity > 1; reservation processed once." });
      await logEvent(supabase, {
        order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
        level: "warn", message: "Line item quantity > 1 for a reserved jersey. Manual review needed.",
        meta: { qty, jerseyNumber, lineItemId },
      });
    }

    try {
      const { data: pending, error: pendingErr } = await supabase
        .from("pending_allocations")
        .select("id, status, expires_at, inventory_id, jersey_number, size, season_year, year_of_birth, club_id, team_id, player_first_name, player_last_name, is_new_player, keep_existing_jersey, previous_jersey_number, previous_inventory_id, product_type, player_id")
        .eq("id", reservationId)
        .maybeSingle();

      if (pendingErr || !pending) {
        issues.push({ reservationId, issue: "Pending allocation not found." });
        await logEvent(supabase, {
          order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
          level: "error", message: "Reservation ID not found in pending_allocations",
          meta: { lineItemId, qty, jerseyNumber, detail: pendingErr?.message ?? "not found" },
        });
        continue;
      }

      const reservationClubId = String((pending as any).club_id ?? "");
      let isMadeToOrder = false;

      // Idempotency: Shopify retries webhooks — a second delivery is a no-op
      if (pending.status === "purchased" || pending.status === "reconciled") {
        processed += 1;
        continue;
      }

      // Bought in a different size from the one the number was held in: give them the same number
      // in the size bought when it's free, otherwise flag it for a person before packing.
      // Either way the purchase is then recorded as normal.
      try {
        const reservedSize = String((pending as any).size ?? "");
        let boughtSize = String(li.variant_title ?? "").trim();
        let differs = boughtSizeDiffers(reservedSize, boughtSize);
        if (differs && li.product_id != null) {
          // Pack products carry the jersey size in a line property, not the variant.
          const { data: mapRow } = await supabase
            .from("shopify_product_club_map")
            .select("bundle_jersey_property")
            .eq("shopify_product_id", String(li.product_id))
            .maybeSingle();
          const bundleProp = (mapRow as any)?.bundle_jersey_property as string | null | undefined;
          if (bundleProp) {
            boughtSize = propertyValue(li.properties, bundleProp);
            differs = boughtSizeDiffers(reservedSize, boughtSize);
          }
        }
        if (differs) {
          const playerName = `${(pending as any).player_first_name ?? ""} ${(pending as any).player_last_name ?? ""}`.trim();
          const fix = await resolveSizeMismatch({ supabase, pending, reservationId, boughtSizeRaw: boughtSize, nowIso });
          const meta = { jerseyNumber: pending.jersey_number, reservedSize, boughtSize: fix.boughtSize, lineItemId, playerName };
          if (fix.outcome === "flagged") {
            issues.push({ reservationId, issue: `Size mismatch: #${pending.jersey_number} reserved in ${reservedSize}, bought in ${fix.boughtSize}, none free in that size.` });
            await logEvent(supabase, {
              order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
              level: "error", message: `Size mismatch: #${pending.jersey_number} reserved in ${reservedSize}, bought in ${fix.boughtSize}, and that number isn't free in ${fix.boughtSize}. Choose a number with the customer before packing.`,
              meta,
            });
            await writeOrderNoteSizeMismatch(orderId, pending.jersey_number, reservedSize, fix.boughtSize, playerName, false, false);
          } else if (fix.outcome === "swapped") {
            await logEvent(supabase, {
              order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
              level: "warn", message: `Size corrected: #${pending.jersey_number} reserved in ${reservedSize}, ${fix.boughtSize} bought, so ${fix.boughtSize} #${pending.jersey_number} was allocated instead.`,
              meta: { ...meta, newInventoryId: fix.newInventoryId, oldReleased: fix.oldReleased },
            });
            await writeOrderNoteSizeMismatch(orderId, pending.jersey_number, reservedSize, fix.boughtSize, playerName, true, fix.oldReleased);
          } else {
            await logEvent(supabase, {
              order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
              level: "info", message: `Made-to-order size taken from the order: ${fix.boughtSize} (reserved as ${reservedSize}).`,
              meta,
            });
          }
        }
      } catch (e: any) {
        await logEvent(supabase, {
          order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
          level: "warn", message: "Size check failed", meta: { detail: e?.message ?? String(e) },
        });
      }

      // Determine whether this is a clean purchase or needs reconciliation
      // (e.g. hold expired before checkout completed, inventory re-released)
      let reconciliationNeeded = pending.status !== "reserved";

      const invId = String((pending as any).inventory_id ?? "");
      if (!invId) {
        reconciliationNeeded = true;
        await logEvent(supabase, {
          order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
          level: "error", message: "Pending allocation missing inventory_id",
        });
      } else {
        const { data: inv } = await supabase
          .from("inventory").select("id, status").eq("id", invId).maybeSingle();

        const invStatus = String((inv as any)?.status ?? "");
        if (!inv) {
          reconciliationNeeded = true;
          await logEvent(supabase, {
            order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
            level: "error", message: "Inventory row missing for reservation",
            meta: { invId },
          });
        } else if (invStatus === "Available") {
          // Hold expired and stock was re-released; claim it back if still free
          const { data: reclaimed } = await supabase
            .from("inventory")
            .update({ status: "Allocated", allocation_date: nowIso })
            .eq("id", invId)
            .eq("status", "Available")
            .select("id");

          if (!reclaimed || reclaimed.length === 0) {
            reconciliationNeeded = true;
            await logEvent(supabase, {
              order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
              level: "error", message: "Could not re-claim expired inventory (taken by someone else). Manual review needed.",
              meta: { invId },
            });
          }
        } else if (invStatus === "Pending") {
          // Made-to-order reservation: delete the placeholder inventory row.
          // Must null out pending_allocations.inventory_id first — the FK constraint
          // prevents deleting the inventory row while the pending_allocation references it.
          await supabase
            .from("pending_allocations")
            .update({ inventory_id: null })
            .eq("id", reservationId);
          const { error: delInvErr } = await supabase
            .from("inventory")
            .delete()
            .eq("id", invId)
            .eq("status", "Pending");
          if (delInvErr) {
            reconciliationNeeded = true;
            await logEvent(supabase, {
              order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
              level: "error", message: "Could not delete made-to-order placeholder inventory row. Manual review needed.",
              meta: { invId, detail: delInvErr.message },
            });
          } else {
            isMadeToOrder = true;
          }
        } else if (invStatus !== "Allocated") {
          reconciliationNeeded = true;
          await logEvent(supabase, {
            order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
            level: "error", message: "Inventory row in unexpected status", meta: { invId, invStatus },
          });
        }
      }

      const newStatus = reconciliationNeeded ? "reconciled" : "purchased";

      const { error: upErr } = await supabase
        .from("pending_allocations")
        .update({
          status: newStatus,
          order_id: orderId,
          order_number: orderNumber || null,
          shopify_line_item_id: lineItemId,
          purchased_at: nowIso,
        })
        .eq("id", reservationId);

      if (upErr) {
        issues.push({ reservationId, issue: "Failed to update pending allocation.", detail: upErr.message });
        await logEvent(supabase, {
          order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
          level: "error", message: "Failed to mark pending allocation purchased",
          meta: { detail: upErr.message },
        });
        continue;
      }

      processed += 1;
      await logEvent(supabase, {
        order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
        level: reconciliationNeeded ? "warn" : "info",
        message: reconciliationNeeded
          ? "Order recorded but flagged 'reconciled' — review in admin"
          : "Reservation purchased",
        meta: { jerseyNumber, lineItemId },
      });

      // Write a sales record to the orders table (for the Sales History admin page).
      // Only write for clean purchases — reconciled orders need manual review first.
      if (!reconciliationNeeded) {
        try {
          const p = pending as any;
          const playerFirstName: string = p.player_first_name ?? "";
          const playerLastName: string = p.player_last_name ?? "";
          const isNewPlayerFlag: boolean | null = p.is_new_player ?? null;
          const keepExistingFlag: boolean | null = p.keep_existing_jersey ?? null;
          const prevJerseyNum: number | null = p.previous_jersey_number ?? null;
          const prevInventoryId: string | null = p.previous_inventory_id ?? null;
          const playerName = [playerFirstName, playerLastName].filter(Boolean).join(" ").trim();
          const clubId = String(p.club_id ?? "");
          const newJerseyNum = Number(p.jersey_number) || null;

          // Look up club name
          let clubName = "";
          if (clubId) {
            const { data: clubRow } = await supabase
              .from("clubs").select("name").eq("id", clubId).maybeSingle();
            clubName = (clubRow as any)?.name ?? "";
          }

          // Resolved below (when player identity is known) and reused by the orders
          // insert further down, so it must live in this outer scope.
          let pendingTeamName: string | null = null;

          // ── Player record management ─────────────────────────────────────────
          if (playerFirstName && playerLastName && p.year_of_birth && clubId) {
            const yob = Number(p.year_of_birth);

            // Resolve the team this specific purchase was for (from the widget's team
            // dropdown, stored as pending_allocations.team_id -> teams.id). A player can
            // have multiple players rows -- one per team membership (this already happens
            // organically via BC import for real multi-team players) -- so matching by
            // name+YOB+club ALONE is not enough to find the right row once a player plays
            // for more than one team (e.g. "playing up" a second jersey for a higher team).
            let pendingTeamAgeGroup: string | null = null;
            const pendingTeamId = (p.team_id ?? "").toString().trim();
            if (pendingTeamId) {
              const { data: teamRow } = await supabase
                .from("teams")
                .select("name, age_group")
                .eq("id", pendingTeamId)
                .maybeSingle();
              pendingTeamName = (teamRow as any)?.name ?? null;
              pendingTeamAgeGroup = (teamRow as any)?.age_group ?? null;
            }

            if (isNewPlayerFlag === true) {
              // New player — insert a fresh player record
              await supabase.from("players").insert({
                first_name: playerFirstName,
                last_name: playerLastName,
                year_of_birth: yob,
                club_id: clubId,
                final_shirt: newJerseyNum,
                team_name: pendingTeamName,
                age_group: pendingTeamAgeGroup,
              });
            } else if (isNewPlayerFlag === false) {
              // The profile the buyer confirmed in the widget ("Did you mean…?"). BC profiles
              // have no birth year, so the name + birth-year search below never finds them.
              let ownProfile: { id: string; final_shirt: number | null; year_of_birth: number | null } | null = null;
              if (p.player_id) {
                const { data: own } = await supabase
                  .from("players")
                  .select("id, final_shirt, year_of_birth")
                  .eq("id", p.player_id)
                  .eq("club_id", clubId)
                  .is("deleted_at", null)
                  .maybeSingle();
                ownProfile = (own as any) ?? null;
              }

              if (ownProfile && purchaseUpdatesOwnProfile(keepExistingFlag, newJerseyNum, ownProfile.final_shirt)) {
                await supabase
                  .from("players")
                  .update({ final_shirt: newJerseyNum, year_of_birth: ownProfile.year_of_birth ?? yob })
                  .eq("id", ownProfile.id);
              } else {
                // Existing player — find the row for THIS specific team (when known) and
                // update its final_shirt. If no row exists for this team — either a brand
                // new team-membership (playing up) or a player not yet recorded — INSERT a
                // new row rather than overwriting an unrelated team's record.
                const { data: existingPlayers } = await supabase
                  .from("players")
                  .select("id, team_name")
                  .eq("club_id", clubId)
                  .ilike("first_name", playerFirstName)
                  .ilike("last_name", playerLastName)
                  .eq("year_of_birth", yob);

                const rows = (existingPlayers ?? []) as any[];
                const existingPlayer = pendingTeamName
                  ? rows.find((r) => r.team_name === pendingTeamName)
                  : rows[0];

                if (existingPlayer?.id) {
                  await supabase
                    .from("players")
                    .update({ final_shirt: newJerseyNum })
                    .eq("id", existingPlayer.id);
                } else {
                  // No row for this team — insert a new one (covers both "not found at all"
                  // and "found, but only for a different team membership").
                  await supabase.from("players").insert({
                    first_name: playerFirstName,
                    last_name: playerLastName,
                    year_of_birth: yob,
                    club_id: clubId,
                    final_shirt: newJerseyNum,
                    team_name: pendingTeamName,
                    age_group: pendingTeamAgeGroup,
                  });
                }
              }

              // If they're releasing their old jersey, write it off permanently.
              // The physical jersey leaves H2H's pool (player sells second-hand).
              // NOT returned to Available — drops out of inventory so StockPlanner
              // flags reduced stock and can recommend reprinting that number.
              if (keepExistingFlag === false && prevInventoryId) {
                await supabase
                  .from("inventory")
                  .update({ status: "Written Off", allocation_date: null, allocated_player_id: null })
                  .eq("id", prevInventoryId)
                  .eq("status", "Allocated"); // guard: only write off if still allocated
              }
            }
          }
          // ────────────────────────────────────────────────────────────────────

          const { error: insertErr } = await supabase.from("orders").insert({
            id: reservationId,
            reservation_id: reservationId,
            shopify_order_id: orderId,
            order_number: orderNumber || null,
            order_date: nowIso,
            player_name: playerName,
            player_first_name: playerFirstName || null,
            player_last_name: playerLastName || null,
            is_new_player: isNewPlayerFlag,
            keep_existing_jersey: keepExistingFlag,
            shopify_buyer_name: shopifyBuyerName,
            club_id: clubId,
            team_name: pendingTeamName ?? String(p.team_id ?? ""),
            product_name: clubName,
            size: String(p.size ?? ""),
            number: String(p.jersey_number ?? jerseyNumber),
            jersey_number: newJerseyNum,
            year_of_birth: Number(p.year_of_birth) || null,
            season_year: Number(p.season_year) || null,
            purchased_at: nowIso,
            product_type: p.product_type ?? "default",
          });
          if (insertErr) {
            await logEvent(supabase, {
              order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
              level: "error", message: "Failed to write to orders table",
              meta: { detail: insertErr.message, code: (insertErr as any).code },
            });
          }
        } catch (salesErr: any) {
          await logEvent(supabase, {
            order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
            level: "error", message: "Exception writing to orders table",
            meta: { detail: salesErr?.message ?? String(salesErr) },
          });
        }

        // Made-to-order: write to preorder_requests so it appears in the Pre-Order Manager.
        // The placeholder inventory row was already deleted above.
        if (isMadeToOrder) {
          try {
            const p = pending as any;
            const jerseyNum = Number(p.jersey_number) || null;
            const { error: poErr } = await supabase.from("preorder_requests").insert({
              club_id: String(p.club_id ?? ""),
              first_name: p.player_first_name ?? "",
              last_name: p.player_last_name ?? "",
              year_of_birth: p.year_of_birth ? Number(p.year_of_birth) : null,
              size: p.size ?? "Unknown",
              pref_1: jerseyNum,
              any_number: false,
              claimed_current: jerseyNum,
              assigned_number: jerseyNum,
              status: "allocated",
              season: String(p.season_year ?? new Date().getFullYear()),
              shopify_order_id: orderId,
              shopify_line_item_id: lineItemId,
              order_number: orderNumber || null,
              paid_at: nowIso,
              shopify_product_id: li.product_id != null ? String(li.product_id) : null,
            });
            if (poErr) {
              await logEvent(supabase, {
                order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
                level: "error", message: "Failed to write MTO order to preorder_requests",
                meta: { detail: poErr.message },
              });
            } else {
              await logEvent(supabase, {
                order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
                level: "info", message: "MTO order written to Pre-Order Manager",
                meta: { jerseyNumber: jerseyNum },
              });
            }
          } catch (mtoErr: any) {
            await logEvent(supabase, {
              order_id: orderId, order_number: orderNumber, reservation_id: reservationId,
              level: "error", message: "Exception writing MTO order to preorder_requests",
              meta: { detail: mtoErr?.message ?? String(mtoErr) },
            });
          }
        } else {
          // Stock-mode order: queue Shopify inventory sync for this club
          if (reservationClubId) syncClubIds.add(reservationClubId);
        }
      }
    } catch (e: any) {
      issues.push({ reservationId, issue: "Unhandled exception.", detail: e?.message ?? String(e) });
      await logEvent(supabase, {
        level: "error", message: "Unhandled exception processing reservation",
        meta: { detail: e?.message ?? String(e) },
      });
    }
  }

  // Belt-and-suspenders: if no pre-alloc was resolved from line-item properties above,
  // check Shopify cart note_attributes. widget.js writes these via /cart/update.js
  // when the widget confirms on Simple Bundles pages, where the bundle app may use a
  // saved fetch reference that bypasses our window.fetch patch.
  let fallbackLinkedValid = false; // the cart-attribute fallback linked exactly one genuine request to this order
  if (processed === 0 && Array.isArray(payload?.note_attributes) && payload!.note_attributes!.length > 0) {
    const noteAttrs: Record<string, string> = {};
    for (const attr of payload!.note_attributes!) {
      const name = normalizeKey(attr?.name);
      if (name) noteAttrs[name] = String(attr?.value ?? "").trim();
    }
    const paRequestId = noteAttrs[normalizeKey("_h2h_preorder_request_id")] || "";
    const paJerseyNumber = noteAttrs[normalizeKey("_h2h_prealloc_jersey_number")] || "";
    const paJerseyName = noteAttrs[normalizeKey("_h2h_prealloc_jersey_name")] || "";
    if (paRequestId) {
      try {
        // Cart attributes outlive the order they were written for. If this request is already linked
        // to a DIFFERENT order, these are stale (an earlier confirmation riding along on a new cart):
        // don't re-point the request, or the original order loses its link (seen on a Logan record).
        const { data: priorRow } = await supabase
          .from("preorder_requests")
          .select("shopify_order_id")
          .eq("id", paRequestId)
          .maybeSingle();
        const priorOrderId = (priorRow as any)?.shopify_order_id ? String((priorRow as any).shopify_order_id) : null;
        if (priorOrderId && priorOrderId !== orderId) {
          await logEvent(supabase, {
            order_id: orderId, order_number: orderNumber, level: "warn",
            message: "Cart attributes point at a pre-allocated request already linked to another order — treated as stale, not re-linked",
            meta: { preorderRequestId: paRequestId, linkedToOrderId: priorOrderId },
          });
          throw new Error("__stale_link__");
        }
        const { error: paErr } = await supabase
          .from("preorder_requests")
          .update({
            shopify_order_id: orderId,
            order_number: orderNumber || null,
            paid_at: nowIso,
          })
          .eq("id", paRequestId);
        if (paErr) {
          await logEvent(supabase, {
            order_id: orderId, order_number: orderNumber, level: "error",
            message: "Failed to update pre-allocated request (cart-attrs fallback)",
            meta: { detail: paErr.message, preorderRequestId: paRequestId },
          });
        } else {
          processed += 1;
          fallbackLinkedValid = true;
          await writeOrderNotePreallocated(orderId, paJerseyNumber, paJerseyName);
          await logEvent(supabase, {
            order_id: orderId, order_number: orderNumber, level: "info",
            message: "Pre-allocated order note written (cart-attrs fallback)",
            meta: { preorderRequestId: paRequestId, jerseyNumber: paJerseyNumber, jerseyName: paJerseyName },
          });
        }
      } catch (e: any) {
        if (e?.message !== "__stale_link__") { // stale links are already logged above
          await logEvent(supabase, {
            order_id: orderId, order_number: orderNumber, level: "error",
            message: "Exception processing pre-allocated order (cart-attrs fallback)",
            meta: { detail: e?.message ?? String(e), preorderRequestId: paRequestId },
          });
        }
      }
    }
  }

  // Safety net: any line for a require_widget club's product that still has no allocator data
  // (storefront guard blocked/bypassed, direct cart API call, stale cart attributes) is recorded
  // as 'unmatched' and the order is flagged — never a silent sale. Failures here must not affect
  // normal order processing.
  try {
    await flagUnallocatedLines({
      supabase, payload: payload!, lineItems, orderId, orderNumber, nowIso,
      skipUnits: fallbackLinkedValid ? 1 : 0,
    });
  } catch (netErr: any) {
    await logEvent(supabase, {
      order_id: orderId, order_number: orderNumber, level: "error",
      message: "Allocator safety net failed",
      meta: { detail: netErr?.message ?? String(netErr) },
    });
  }

  // Sync available inventory counts to Shopify for every club that had a confirmed
  // stock-mode order this webhook call. Pre-order line items never add to syncClubIds.
  for (const clubId of syncClubIds) {
    try {
      await syncClubToShopify(supabase, clubId);
      await logEvent(supabase, {
        order_id: orderId, order_number: orderNumber, level: "info",
        message: "Shopify inventory synced after order", meta: { clubId },
      });
    } catch (syncErr: any) {
      await logEvent(supabase, {
        order_id: orderId, order_number: orderNumber, level: "warn",
        message: "Shopify inventory sync failed after order — run manual sync from Bulk Stock Upload",
        meta: { clubId, detail: syncErr?.message ?? String(syncErr) },
      });
    }
  }

  // Always 200 — Shopify retries non-2xx, and our failures are logged for review
  return res.status(200).json({ ok: true, orderId, processed, issues });
}
