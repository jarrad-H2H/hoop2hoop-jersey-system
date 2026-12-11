// FILE: src/services/preorder.ts
// FCFS batch allocation engine for pre-order mode.
// Read ALLOCATION_LOGIC.md Section 17 before editing.
import { supabase, fetchAllPages } from "./supabase";

export interface PreorderRequest {
  id: string;
  club_id: string;
  first_name: string;
  last_name: string;
  year_of_birth: number | null;
  size: string;
  age_group: string | null;
  pref_1: number | null;
  pref_2: number | null;
  pref_3: number | null;
  any_number: boolean;
  claimed_current: number | null;
  gender: "Male" | "Female" | null;
  /** Stock pool of the product bought: "mens" | "womens" | "default" (null on FCFS rows before 2026-12-09). */
  product_type?: string | null;
  assigned_number: number | null;
  jersey_number_display?: string | null;
  shopify_order_id: string | null;
  order_number: string | null;
  paid_at: string | null;
  status: "pending" | "allocated" | "overflow" | "locked" | "unmatched";
  created_at: string;
}

const VALID_NUMBERS = Array.from({ length: 100 }, (_, i) => i).filter(n => n !== 69);
const VALID_NUMBER_SET = new Set(VALID_NUMBERS);

/** Which product side a request counts on: "all" = every request is one side (the default). */
type FcfsSide = "mens" | "womens" | "all";

export interface FcfsOptions {
  /**
   * Club setting `widget_config.mens_womens_share_numbers` (Northside Wizards QSL, 2026-12-09):
   * men's and women's orders are numbered separately, so a man and a woman can both get #7.
   * A request whose product isn't known (old rows: no product_type and no gender) still clashes
   * with both sides, so it can never end up sharing a number by accident.
   */
  mensWomensShareNumbers?: boolean;
  /**
   * Club setting `widget_config.age_groups_independent` (Logan Thunder Rep, 2026-12-11): each age
   * group is its own number pool, so a number used in U16 can also be given in U14 whatever the
   * birth years. Off (the default): a number is also blocked for anyone born within a year of its
   * holder, across age groups. The same-pool rule (no two players in one age group share a number)
   * always applies.
   */
  ageGroupsIndependent?: boolean;
}

export interface FcfsResult {
  allocated: number;
  overflow: number;
  pools: Record<string, { allocated: number; overflow: number }>;
  updates: Array<{ id: string; assigned_number: number | null; status: "allocated" | "overflow" }>;
}

/**
 * The FCFS batch allocation itself (no database), for the pending requests of one club + season.
 * `allRequests` must be in payment order (paid_at, then created_at) and exclude overflow rows.
 *
 * Within each pool (age group, plus men's/women's when the club lets them share numbers):
 *  1. Sort by paid_at ASC (earlier payers get priority).
 *  2. claimed_current is tried first (reclaim existing jersey).
 *  3. Then pref_1, pref_2, pref_3 in order.
 *  4. Then any remaining number (for any_number=true, or when all prefs are taken).
 *  5. Overflow status if pool is exhausted (>99 players in one pool).
 * Across age groups of the same side, a number is also blocked for birth years within ±1 of a holder
 * (unless the club has "age groups independent" on).
 *
 * Multi-round safe: already-allocated requests seed the taken numbers, so round-2 requests
 * won't collide with numbers assigned in round 1.
 */
export function allocateFcfs(allRequests: PreorderRequest[], opts: FcfsOptions = {}): FcfsResult {
  const split = opts.mensWomensShareNumbers === true;

  // Split into already-allocated (from prior rounds) and new pending
  const priorAllocated = allRequests.filter(r => r.status === "allocated" || r.status === "locked");
  const pending = allRequests.filter(r => r.status === "pending");

  if (pending.length === 0) {
    return { allocated: 0, overflow: 0, pools: {}, updates: [] };
  }

  const sideOf = (r: PreorderRequest): FcfsSide => {
    if (!split) return "all";
    if (r.product_type === "mens" || r.product_type === "womens") return r.product_type;
    if (r.gender === "Male") return "mens";
    if (r.gender === "Female") return "womens";
    return "all";
  };
  // The sides whose numbers block a request on `side`.
  const clashingSides = (side: FcfsSide): FcfsSide[] => (side === "all" ? ["all", "mens", "womens"] : [side, "all"]);
  const ageOf = (r: PreorderRequest) => r.age_group ?? "unknown";
  const poolKey = (ageGroup: string, side: FcfsSide) =>
    side === "all" ? ageGroup : `${ageGroup} (${side === "mens" ? "men's" : "women's"})`;

  // Numbers taken in each pool (any YOB — no two players in the same pool share a number).
  const takenByPool = new Map<string, Set<number>>();
  // Per side: number → birth years holding it (across ALL age groups), for the ±1 year window
  // across age groups — e.g. a U14 player born 2014 must not share a number with a U12 player
  // born 2015, even though they're in different pools.
  const yobsBySide = new Map<FcfsSide, Map<number, Set<number>>>();

  const markTaken = (ageGroup: string, side: FcfsSide, num: number, yob: number | null) => {
    const key = poolKey(ageGroup, side);
    if (!takenByPool.has(key)) takenByPool.set(key, new Set());
    takenByPool.get(key)!.add(num);
    if (yob == null) return;
    if (!yobsBySide.has(side)) yobsBySide.set(side, new Map());
    const byNumber = yobsBySide.get(side)!;
    if (!byNumber.has(num)) byNumber.set(num, new Set());
    byNumber.get(num)!.add(yob);
  };

  // Seed from ALL prior allocations across all pools
  for (const req of priorAllocated) {
    if (req.assigned_number != null) markTaken(ageOf(req), sideOf(req), req.assigned_number, req.year_of_birth);
  }

  // Returns true if `num` is unavailable for this request.
  // Blocks on: (a) same number in the same pool, (b) a birth year within ±1 in any age group, same side
  // (skipped when the club's age groups are independent).
  const independent = opts.ageGroupsIndependent === true;
  const isUnavailable = (num: number, yob: number | null, ageGroup: string, side: FcfsSide): boolean => {
    for (const s of clashingSides(side)) {
      if (takenByPool.get(poolKey(ageGroup, s))?.has(num)) return true;
      if (yob != null && !independent) {
        const holders = yobsBySide.get(s)?.get(num);
        if (holders) {
          for (const h of holders) {
            if (Math.abs(h - yob) <= 1) return true;
          }
        }
      }
    }
    return false;
  };

  // Pools in first-seen order (pools with prior allocations first), each keeping payment order.
  const poolPending = new Map<string, PreorderRequest[]>();
  for (const req of [...priorAllocated, ...pending]) {
    const key = poolKey(ageOf(req), sideOf(req));
    if (!poolPending.has(key)) poolPending.set(key, []);
    if (req.status === "pending") poolPending.get(key)!.push(req);
  }

  let totalAllocated = 0;
  let totalOverflow = 0;
  const poolSummary: Record<string, { allocated: number; overflow: number }> = {};
  const updates: FcfsResult["updates"] = [];

  for (const [pool, reqs] of poolPending) {
    if (reqs.length === 0) continue;
    let poolAllocated = 0;
    let poolOverflow = 0;

    for (const req of reqs) {
      let assigned: number | null = null;
      const yob = req.year_of_birth;
      const ageGroup = ageOf(req);
      const side = sideOf(req);
      const unavailable = (n: number) => isUnavailable(n, yob, ageGroup, side);

      // 1. Reclaim: try claimed_current first (skip if somehow invalid)
      if (req.claimed_current != null && VALID_NUMBER_SET.has(req.claimed_current) && !unavailable(req.claimed_current)) {
        assigned = req.claimed_current;
      }

      // 2. Stated preferences in order (skip invalid numbers like 69)
      if (assigned == null) {
        for (const pref of [req.pref_1, req.pref_2, req.pref_3]) {
          if (pref != null && VALID_NUMBER_SET.has(pref) && !unavailable(pref)) {
            assigned = pref;
            break;
          }
        }
      }

      // 3. Any available number — for any_number=true, or when all stated prefs are unavailable
      if (assigned == null) {
        const prefs = [req.pref_1, req.pref_2, req.pref_3].filter((p): p is number => p != null);
        const allPrefsUnavailable = prefs.length > 0 && prefs.every(p => unavailable(p));
        if (req.any_number || allPrefsUnavailable || prefs.length === 0) {
          for (const n of VALID_NUMBERS) {
            if (!unavailable(n)) {
              assigned = n;
              break;
            }
          }
        }
      }

      if (assigned != null) {
        markTaken(ageGroup, side, assigned, yob);
        poolAllocated++;
        updates.push({ id: req.id, assigned_number: assigned, status: "allocated" });
      } else {
        poolOverflow++;
        updates.push({ id: req.id, assigned_number: null, status: "overflow" });
      }
    }

    totalAllocated += poolAllocated;
    totalOverflow += poolOverflow;
    poolSummary[pool] = { allocated: poolAllocated, overflow: poolOverflow };
  }

  return { allocated: totalAllocated, overflow: totalOverflow, pools: poolSummary, updates };
}

/**
 * Runs the FCFS batch allocation (see allocateFcfs) for all pending preorder_requests of a
 * club + season, and saves the assigned numbers.
 */
export async function runFcfsAllocation(
  clubId: string,
  season: string
): Promise<{ allocated: number; overflow: number; pools: Record<string, { allocated: number; overflow: number }> }> {
  const { data: clubRow, error: clubErr } = await supabase
    .from("clubs")
    .select("widget_config")
    .eq("id", clubId)
    .maybeSingle();
  if (clubErr) throw clubErr;
  const mensWomensShareNumbers = (clubRow as any)?.widget_config?.mens_womens_share_numbers === true;
  const ageGroupsIndependent = (clubRow as any)?.widget_config?.age_groups_independent === true;

  // Fetch all non-overflow requests to seed already-taken numbers from prior rounds
  const allRequests = await fetchAllPages<PreorderRequest>((from, to) =>
    supabase
      .from("preorder_requests")
      .select("id, club_id, first_name, last_name, year_of_birth, gender, product_type, size, age_group, pref_1, pref_2, pref_3, any_number, claimed_current, assigned_number, paid_at, status, created_at, shopify_order_id, order_number")
      .eq("club_id", clubId)
      .eq("season", season)
      .neq("status", "overflow")
      .order("paid_at", { ascending: true, nullsFirst: false })
      .order("created_at", { ascending: true })
      .range(from, to)
  );

  const { allocated, overflow, pools, updates } = allocateFcfs(allRequests, { mensWomensShareNumbers, ageGroupsIndependent });

  // Write all assignments in parallel
  await Promise.all(
    updates.map(u =>
      supabase
        .from("preorder_requests")
        .update({ assigned_number: u.assigned_number, status: u.status })
        .eq("id", u.id)
    )
  );

  return { allocated, overflow, pools };
}

/**
 * Finalise pre-order: writes assigned numbers to players.final_shirt, creates inventory rows,
 * and marks each request as "locked". Call after running FCFS allocation and reviewing results.
 */
interface FinaliseRow {
  id: string;
  first_name: string;
  last_name: string;
  year_of_birth: number | null;
  size: string | null;
  age_group: string | null;
  assigned_number: number;
  jersey_number_display: string | null;
  player_id: string | null;
  product_type: string | null;
  shopify_order_id: string | null;
  shopify_line_item_id: string | null;
  jersey_name: string | null;
}

export interface ShopifyOrderUpdate {
  shopifyOrderId: string;
  shopifyLineItemId: string;
  jerseyNumber: number;
  jerseyNumberDisplay: string | null;
  firstName: string;
  lastName: string;
  jerseyName: string | null;
}

export async function finalisePreorder(
  clubId: string,
  season: string
): Promise<{ locked: number; errors: string[]; shopifyUpdates: ShopifyOrderUpdate[] }> {
  const requests = await fetchAllPages<FinaliseRow>((from, to) =>
    supabase
      .from("preorder_requests")
      .select("id, first_name, last_name, year_of_birth, size, age_group, assigned_number, jersey_number_display, player_id, product_type, shopify_order_id, shopify_line_item_id, jersey_name")
      .eq("club_id", clubId)
      .eq("season", season)
      .eq("status", "allocated")
      .not("assigned_number", "is", null)
      .range(from, to) as any
  );

  let locked = 0;
  const errors: string[] = [];
  const shopifyUpdates: ShopifyOrderUpdate[] = [];

  for (const req of requests) {
    if (req.assigned_number == null) continue;
    if (!req.size) {
      errors.push(`${req.first_name} ${req.last_name}: no size recorded — skipped (player may not have confirmed their size yet)`);
      continue;
    }
    try {
      if (req.player_id) {
        await supabase.from("players").update({ final_shirt: req.assigned_number }).eq("id", req.player_id);
      } else {
        let lookupQuery = supabase
          .from("players").select("id")
          .eq("club_id", clubId)
          .ilike("first_name", req.first_name)
          .ilike("last_name", req.last_name);
        if (req.year_of_birth != null) {
          lookupQuery = lookupQuery.eq("year_of_birth", req.year_of_birth);
        }
        const { data: existing } = await lookupQuery.limit(1);
        const player = (existing ?? [])[0] as { id: string } | undefined;
        if (player?.id) {
          await supabase.from("players").update({ final_shirt: req.assigned_number }).eq("id", player.id);
        } else {
          await supabase.from("players").insert({
            first_name: req.first_name, last_name: req.last_name,
            year_of_birth: req.year_of_birth, club_id: clubId,
            final_shirt: req.assigned_number, age_group: req.age_group,
          });
        }
      }
      // inventory.product_type only allows default/mens/womens/legacy -- a unisex request is "default".
      const { error: invErr } = await supabase.from("inventory").insert({
        club_id: clubId,
        jersey_number: req.assigned_number,
        size: req.size,
        status: "Allocated",
        product_type: req.product_type === "mens" || req.product_type === "womens" ? req.product_type : "default",
      });
      if (invErr) throw new Error(invErr.message);
      const { error: lockErr } = await supabase.from("preorder_requests").update({ status: "locked" }).eq("id", req.id);
      if (lockErr) throw new Error(lockErr.message);
      locked++;
      if (req.shopify_order_id && req.shopify_line_item_id) {
        shopifyUpdates.push({
          shopifyOrderId: req.shopify_order_id,
          shopifyLineItemId: req.shopify_line_item_id,
          jerseyNumber: req.assigned_number,
          jerseyNumberDisplay: req.jersey_number_display ?? null,
          firstName: req.first_name,
          lastName: req.last_name,
          jerseyName: req.jersey_name ?? null,
        });
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "unknown error";
      errors.push(`${req.first_name} ${req.last_name}: ${msg}`);
    }
  }

  return { locked, errors, shopifyUpdates };
}

/** Returns ShopifyOrderUpdate entries for all locked requests that have both IDs set.
 *  Used by the re-sync flow to push allocated numbers to Shopify without re-finalising. */
export async function getLockedShopifyUpdates(
  clubId: string,
  season: string
): Promise<ShopifyOrderUpdate[]> {
  const rows = await fetchAllPages<{ shopify_order_id: string; shopify_line_item_id: string; assigned_number: number; jersey_number_display: string | null; first_name: string; last_name: string; jersey_name: string | null }>((from, to) =>
    supabase
      .from("preorder_requests")
      .select("shopify_order_id, shopify_line_item_id, assigned_number, jersey_number_display, first_name, last_name, jersey_name")
      .eq("club_id", clubId)
      .eq("season", season)
      .eq("status", "locked")
      .not("shopify_order_id", "is", null)
      .not("shopify_line_item_id", "is", null)
      .not("assigned_number", "is", null)
      .range(from, to) as any
  );
  return rows.map(r => ({
    shopifyOrderId: r.shopify_order_id,
    shopifyLineItemId: r.shopify_line_item_id,
    jerseyNumber: r.assigned_number,
    jerseyNumberDisplay: r.jersey_number_display ?? null,
    firstName: r.first_name,
    lastName: r.last_name,
    jerseyName: r.jersey_name ?? null,
  }));
}

export interface PreallocatedImportRow {
  first_name: string;
  last_name: string;
  /** null = number not yet decided (TBC); the club fills it in later in Pre-Order Manager. */
  jersey_number: number | null;
  jersey_number_display?: string | null;
  year_of_birth: number | null;
  gender?: string | null;
  age_group?: string | null;
  parent_1_name?: string | null;
  parent_1_email?: string | null;
  parent_1_mobile?: string | null;
  parent_2_name?: string | null;
  parent_2_email?: string | null;
  parent_2_mobile?: string | null;
}

export interface ImportPreallocatedResult {
  inserted: number;
  updated: number;
  skipped: number;
  errors: string[];
}

/** Imports pre-allocated roster data into preorder_requests for a club+season.
 *  A row's jersey number may be null (TBC): the player still confirms size + jersey name
 *  in the widget and the club assigns the number later.
 *  Creates rows with status='needs_size' (awaiting player size confirmation via widget).
 *  Upserts by matching first_name + last_name + year_of_birth within the club+season. */
export async function importPreallocatedRoster(
  clubId: string,
  season: string,
  rows: PreallocatedImportRow[],
  productType: "unisex" | "mens" | "womens" = "unisex",
  ageGroup?: string | null
): Promise<ImportPreallocatedResult> {
  const result: ImportPreallocatedResult = { inserted: 0, updated: 0, skipped: 0, errors: [] };

  // Load existing rows for this club+season to detect duplicates
  const existing = await fetchAllPages<{ id: string; first_name: string; last_name: string; year_of_birth: number }>((from, to) =>
    supabase
      .from("preorder_requests")
      .select("id, first_name, last_name, year_of_birth")
      .eq("club_id", clubId)
      .eq("season", season)
      .range(from, to) as any
  );

  const existingKey = (r: { first_name: string; last_name: string; year_of_birth: number | null }) =>
    `${r.first_name.trim().toLowerCase()}|${r.last_name.trim().toLowerCase()}|${r.year_of_birth ?? ""}`;

  const existingMap = new Map(existing.map(r => [existingKey(r), r.id]));

  for (const row of rows) {
    const key = existingKey({ first_name: row.first_name, last_name: row.last_name, year_of_birth: row.year_of_birth });
    const existingId = existingMap.get(key);

    const payload = {
      club_id: clubId,
      season,
      first_name: row.first_name.trim(),
      last_name: row.last_name.trim(),
      year_of_birth: row.year_of_birth ?? null,
      gender: (row.gender ?? null) as "Male" | "Female" | null,
      age_group: row.age_group ?? ageGroup ?? null,
      assigned_number: row.jersey_number,
      jersey_number_display: row.jersey_number_display ?? null,
      jersey_name: row.last_name.trim().toUpperCase(),
      status: "needs_size" as const,
      size: null,
      product_type: productType,
      any_number: false,
      pref_1: null,
      pref_2: null,
      pref_3: null,
      parent_1_name: row.parent_1_name ?? null,
      parent_1_email: row.parent_1_email ?? null,
      parent_1_mobile: row.parent_1_mobile ?? null,
      parent_2_name: row.parent_2_name ?? null,
      parent_2_email: row.parent_2_email ?? null,
      parent_2_mobile: row.parent_2_mobile ?? null,
    };

    if (existingId) {
      // Update the existing row's jersey number and parent info (leave size/jersey_name if already confirmed)
      const { error } = await supabase
        .from("preorder_requests")
        .update({
          // A blank/TBC number in the file must never wipe out a number already set.
          ...(payload.assigned_number != null
            ? { assigned_number: payload.assigned_number, jersey_number_display: payload.jersey_number_display }
            : {}),
          jersey_name: payload.jersey_name,
          gender: payload.gender,
          age_group: payload.age_group,
          parent_1_name: payload.parent_1_name,
          parent_1_email: payload.parent_1_email,
          parent_1_mobile: payload.parent_1_mobile,
          parent_2_name: payload.parent_2_name,
          parent_2_email: payload.parent_2_email,
          parent_2_mobile: payload.parent_2_mobile,
        })
        .eq("id", existingId)
        .in("status", ["needs_size"]);
      if (error) {
        result.errors.push(`${row.first_name} ${row.last_name}: ${error.message}`);
      } else {
        result.updated++;
      }
    } else {
      const { error } = await supabase
        .from("preorder_requests")
        .insert(payload);
      if (error) {
        result.errors.push(`${row.first_name} ${row.last_name}: ${error.message}`);
      } else {
        result.inserted++;
      }
    }
  }

  return result;
}

/** Validates a row from the admin correction Excel import.
 *  Returns an error string, or null if valid. */
export function validateImportRow(
  row: Record<string, unknown>,
  rowNum: number
): string | null {
  const requestId = String(row["request_id"] ?? "").trim();
  if (!requestId) return `Row ${rowNum}: request_id is blank.`;

  const rawAssigned = row["assigned_number"];
  if (rawAssigned === undefined || rawAssigned === null || rawAssigned === "") return null; // blank = leave unchanged

  const n = Number(rawAssigned);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 99 || n === 69) {
    return `Row ${rowNum}: assigned_number "${rawAssigned}" is not a valid jersey number (0–99, not 69).`;
  }

  return null;
}
