// FILE: src/pages/PreOrderManager.tsx
// Admin page for managing per-club pre-order windows, running FCFS allocation,
// and importing/exporting correction spreadsheets.
// See ALLOCATION_LOGIC.md Section 17 for full design.
import React, { useCallback, useEffect, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { supabase, fetchAllPages } from "../services/supabase";
import { runFcfsAllocation, validateImportRow, finalisePreorder, getLockedShopifyUpdates, importPreallocatedRoster, type PreorderRequest, type ShopifyOrderUpdate, type PreallocatedImportRow } from "../services/preorder";
import { ClipboardList, ClipboardCheck, Download, Upload, Play, Lock, Unlock, RefreshCw, Trash2, Pencil, Plus, Check, X, GitMerge, Search } from "lucide-react";
import { SkeletonTable } from "../components/ui/Skeleton";
import EmptyState from "../components/ui/EmptyState";
import TeamListCheck from "../components/TeamListCheck";

type PreorderMode = "off" | "open" | "closed" | "locked";

// "00" must round-trip as text — numeric 0 is ambiguous (could be 0 or 00).
// Returns { assigned_number, jersey_number_display } ready to write to the DB.
function parseJerseyNumberInput(raw: string): { assigned_number: number | null; jersey_number_display: string | null } {
  const v = raw.trim();
  if (!v) return { assigned_number: null, jersey_number_display: null };
  if (v === "00") return { assigned_number: 0, jersey_number_display: "00" };
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return { assigned_number: null, jersey_number_display: null };
  return { assigned_number: n, jersey_number_display: null };
}

interface Club {
  id: string;
  name: string;
  preorder_mode: PreorderMode;
  allocation_type: "fcfs" | "pre_allocated";
  active_preorder_season: string | null;
  widget_config: { age_group_mode?: string; age_groups?: Array<{ label: string }>; current_window_age_group?: string | null } | null;
}

const MODE_BADGE: Record<PreorderMode, { label: string; className: string }> = {
  off: { label: "Off", className: "bg-gray-100 text-gray-700 border-gray-300" },
  open: { label: "Open", className: "bg-green-100 text-green-800 border-green-300" },
  closed: { label: "Closed", className: "bg-yellow-100 text-yellow-800 border-yellow-300" },
  locked: { label: "Locked", className: "bg-blue-100 text-blue-700 border-blue-300" },
};

const STATUS_BADGE: Record<string, string> = {
  pending: "bg-gray-100 text-gray-700",
  needs_size: "bg-amber-100 text-amber-800",
  allocated: "bg-green-100 text-green-800",
  overflow: "bg-red-100 text-red-700",
  locked: "bg-blue-100 text-blue-700",
  unmatched: "bg-purple-100 text-purple-800",
};

const FILTER_OPTIONS: { label: string; status: string; activeClass: string }[] = [
  { label: "Allocated",     status: "allocated",  activeClass: "bg-green-100 text-green-800 border-green-300" },
  { label: "Awaiting size", status: "needs_size", activeClass: "bg-amber-100 text-amber-800 border-amber-300" },
  { label: "Confirmed",     status: "locked",     activeClass: "bg-blue-100 text-blue-700 border-blue-300" },
  { label: "Unmatched",     status: "unmatched",  activeClass: "bg-purple-100 text-purple-800 border-purple-300" },
];

type SortColumn = "index" | "player" | "yob" | "gender" | "age_group" | "size" | "assigned_number" | "status" | "paid_at";
type SortDir = "asc" | "desc";

const EXPORT_COLUMNS = [
  "request_id", "club_name", "age_group", "first_name", "last_name",
  "year_of_birth", "gender", "size", "jersey_name", "pref_1", "pref_2", "pref_3", "any_number",
  "claimed_current", "assigned_number", "status", "order_number", "paid_at", "admin_notes",
];

const CURRENT_SEASON = new Date().getFullYear();

/** Orders per request to /api/preorder/sync-orders. The server sends them to Shopify one at a time
 *  (Shopify allows ~2 calls a second), so a group of 10 finishes well inside Vercel's time limit. */
const SHOPIFY_SYNC_GROUP = 10;

/** Writes allocated numbers into the Shopify order notes, a group at a time. */
async function sendNumbersToShopify(updates: ShopifyOrderUpdate[]): Promise<{ updated: number; errors: string[]; failedToReach: boolean }> {
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token ?? "";
  let updated = 0;
  const errors: string[] = [];
  let reached = false;
  for (let i = 0; i < updates.length; i += SHOPIFY_SYNC_GROUP) {
    const group = updates.slice(i, i + SHOPIFY_SYNC_GROUP);
    try {
      const res = await fetch("/api/preorder/sync-orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
        body: JSON.stringify({ orders: group }),
      });
      const json = await res.json();
      reached = true;
      if (json.ok) {
        updated += json.updated ?? 0;
        errors.push(...(json.errors ?? []));
      } else {
        errors.push(`${group.length} order(s): ${json.error ?? `HTTP ${res.status}`}`);
      }
    } catch (e: any) {
      errors.push(`${group.length} order(s): ${e?.message ?? "request failed"}`);
    }
  }
  return { updated, errors, failedToReach: !reached };
}

function describeSyncErrors(errors: string[]): string {
  if (errors.length === 0) return "";
  return ` ${errors.length} Shopify update error(s), first: ${errors[0]}. Press Re-sync Shopify Orders to try those again (orders already done are not doubled).`;
}

const PreOrderManager: React.FC = () => {
  const [clubs, setClubs] = useState<Club[]>([]);
  const [selectedClubId, setSelectedClubId] = useState<string>("");
  const [season, setSeason] = useState<string>(String(CURRENT_SEASON));
  const [loadingClubs, setLoadingClubs] = useState(true);

  const [requests, setRequests] = useState<PreorderRequest[]>([]);
  const [loadingRequests, setLoadingRequests] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [actionLoading, setActionLoading] = useState(false);
  const [actionMsg, setActionMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [rosterImportError, setRosterImportError] = useState<string | null>(null);
  const [rosterImportSuccess, setRosterImportSuccess] = useState<string | null>(null);
  const [rosterProductType, setRosterProductType] = useState<"" | "unisex" | "mens" | "womens">("");
  const rosterFileInputRef = useRef<HTMLInputElement>(null);

  const [availableSeasons, setAvailableSeasons] = useState<string[]>([]);
  const [addingNewSeason, setAddingNewSeason] = useState(false);
  const [newSeasonInput, setNewSeasonInput] = useState("");
  const [settingActiveSeason, setSettingActiveSeason] = useState(false);
  const [windowAgeGroup, setWindowAgeGroup] = useState<string>("");

  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Record<string, any>>({});
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [addingRow, setAddingRow] = useState(false);
  const [newRowDraft, setNewRowDraft] = useState<Record<string, any>>({});
  const [newRowSaving, setNewRowSaving] = useState(false);
  const [newRowError, setNewRowError] = useState<string | null>(null);

  const [statusFilters, setStatusFilters] = useState<Set<string>>(new Set());
  const [ageGroupFilter, setAgeGroupFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [sortColumn, setSortColumn] = useState<SortColumn>("index");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  // Check orders against a club-supplied team list (read-only)
  const [showTeamListCheck, setShowTeamListCheck] = useState(false);

  // Merge unmatched → needs_size
  const [mergingRequest, setMergingRequest] = useState<PreorderRequest | null>(null);
  const [mergeTarget, setMergeTarget] = useState<PreorderRequest | null>(null);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  const selectedClub = clubs.find(c => c.id === selectedClubId) ?? null;

  // ── Load available seasons for selected club ────────────────────────────────
  const loadAvailableSeasons = useCallback(async (clubId: string) => {
    if (!clubId) return;
    const { data } = await supabase
      .from("preorder_requests")
      .select("season")
      .eq("club_id", clubId)
      .order("season", { ascending: false });
    const distinct = [...new Set((data ?? []).map((r: any) => String(r.season)))];
    setAvailableSeasons(distinct);
    if (distinct.length > 0 && !distinct.includes(season)) {
      setSeason(distinct[0]);
    }
  }, [season]);

  // ── Load clubs ──────────────────────────────────────────────────────────────
  const loadClubs = useCallback(async () => {
    setLoadingClubs(true);
    const { data } = await supabase
      .from("clubs")
      .select("id, name, preorder_mode, allocation_type, active_preorder_season, widget_config")
      .eq("is_client", true)
      .order("name");
    setClubs(((data ?? []) as any[]).map(c => ({ ...c, allocation_type: c.allocation_type ?? "fcfs" })) as Club[]);
    if (data && data.length > 0 && !selectedClubId) {
      setSelectedClubId((data[0] as Club).id);
    }
    setLoadingClubs(false);
  }, [selectedClubId]);

  useEffect(() => { void loadClubs(); }, []);

  // Reset window age group picker, status filters, age group filter, and sort when selected club or season changes
  useEffect(() => { setWindowAgeGroup(""); setStatusFilters(new Set()); setAgeGroupFilter(""); setSearchQuery(""); setSortColumn("index"); setSortDir("asc"); }, [selectedClubId]);
  useEffect(() => { setStatusFilters(new Set()); setAgeGroupFilter(""); setSearchQuery(""); setSortColumn("index"); setSortDir("asc"); }, [season]);

  // ── Load requests ───────────────────────────────────────────────────────────
  const loadRequests = useCallback(async () => {
    if (!selectedClubId) { setRequests([]); return; }
    setLoadingRequests(true);
    setLoadError(null);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setLoadError("Session expired — please sign out and sign back in to view pre-order requests.");
        return;
      }
      const rows = await fetchAllPages<PreorderRequest>((from, to) =>
        supabase
          .from("preorder_requests")
          .select("id, club_id, first_name, last_name, year_of_birth, gender, size, age_group, pref_1, pref_2, pref_3, any_number, claimed_current, assigned_number, jersey_number_display, shopify_order_id, order_number, paid_at, status, created_at, jersey_name")
          .eq("club_id", selectedClubId)
          .eq("season", season)
          .order("paid_at", { ascending: true, nullsFirst: false })
          .order("created_at", { ascending: true })
          .range(from, to)
      );
      setRequests(rows);
    } catch (e: any) {
      setLoadError(e?.message ?? "Failed to load requests. Your session may have expired — try signing out and back in.");
    } finally {
      setLoadingRequests(false);
    }
  }, [selectedClubId, season]);

  useEffect(() => { void loadRequests(); }, [loadRequests]);
  useEffect(() => { if (selectedClubId) void loadAvailableSeasons(selectedClubId); }, [selectedClubId]);

  // ── Mode actions ────────────────────────────────────────────────────────────
  const setMode = async (mode: PreorderMode) => {
    if (!selectedClubId) return;
    setActionLoading(true);
    setActionMsg(null);
    const { error } = await supabase
      .from("clubs")
      .update({ preorder_mode: mode })
      .eq("id", selectedClubId);
    if (error) {
      setActionMsg({ type: "err", text: `Failed to update mode: ${error.message}` });
    } else {
      setClubs(prev => prev.map(c => c.id === selectedClubId ? { ...c, preorder_mode: mode } : c));
      setActionMsg({ type: "ok", text: `Pre-order window ${mode === "open" ? "opened" : mode === "closed" ? "closed" : "locked"}.` });
    }
    setActionLoading(false);
  };

  const handleGenerateReport = async () => {
    if (!selectedClubId) return;
    if (!window.confirm(`Generate allocation report for ${selectedClub?.name ?? "this club"} — season ${season}?\n\nThis will run the FCFS number allocation and download an Excel report for the club to review.`)) return;
    setActionLoading(true);
    setActionMsg(null);
    try {
      const result = await runFcfsAllocation(selectedClubId, season);
      // Fetch the freshly allocated rows so the export includes assigned numbers
      const fresh = await fetchAllPages<PreorderRequest>((from, to) =>
        supabase
          .from("preorder_requests")
          .select("id, club_id, first_name, last_name, year_of_birth, gender, size, age_group, pref_1, pref_2, pref_3, any_number, claimed_current, assigned_number, jersey_number_display, shopify_order_id, order_number, paid_at, status, created_at, jersey_name")
          .eq("club_id", selectedClubId)
          .eq("season", season)
          .order("paid_at", { ascending: true, nullsFirst: false })
          .order("created_at", { ascending: true })
          .range(from, to)
      );
      setRequests(fresh);
      handleExport(fresh);
      const overflowNote = result.overflow > 0 ? ` ⚠️ ${result.overflow} overflow — pool(s) exceeded 99 players, manual resolution needed.` : "";
      setActionMsg({ type: result.overflow > 0 ? "err" : "ok", text: `Report generated and downloaded. Send it to the club for review.${overflowNote}` });
    } catch (e: any) {
      setActionMsg({ type: "err", text: `Report generation failed: ${e?.message ?? "unknown error"}` });
    }
    setActionLoading(false);
  };

  const handleLock = async () => {
    if (!selectedClubId) return;
    // finalisePreorder skips rows with no number, so refuse rather than lock around them.
    const missingNumber = requests.filter(r => r.status === "allocated" && r.assigned_number == null);
    if (missingNumber.length > 0) {
      setActionMsg({
        type: "err",
        text: `Can't finalise yet — ${missingNumber.length} player${missingNumber.length !== 1 ? "s have" : " has"} no jersey number: ${missingNumber.slice(0, 5).map(r => `${r.first_name} ${r.last_name}`).join(", ")}${missingNumber.length > 5 ? "…" : ""}. Add their numbers in the Assigned # column first.`,
      });
      return;
    }
    if (!window.confirm(`Lock & finalise pre-order for ${selectedClub?.name ?? "this club"} — season ${season}?\n\nThis will write assigned numbers to player records and inventory. No further changes can be made via the admin panel after this.`)) return;
    setActionLoading(true);
    setActionMsg(null);
    try {
      const result = await finalisePreorder(selectedClubId, season);
      await setModeNoConfirm("locked");
      await loadRequests();

      const errNote = result.errors.length > 0 ? ` ${result.errors.length} error(s): ${result.errors.slice(0, 3).join("; ")}` : "";
      let shopifyNote = "";

      // Write allocated numbers into the Shopify order notes (shows on packing slip)
      if (result.shopifyUpdates.length > 0) {
        const sync = await sendNumbersToShopify(result.shopifyUpdates);
        shopifyNote = sync.failedToReach
          ? " Could not update Shopify orders — numbers are locked in the system; press Re-sync Shopify Orders."
          : ` ${sync.updated} Shopify order${sync.updated !== 1 ? "s" : ""} updated with allocated numbers.${describeSyncErrors(sync.errors)}`;
      }

      const hasErr = result.errors.length > 0;
      setActionMsg({ type: hasErr ? "err" : "ok", text: `Confirmed ${result.locked} allocations.${errNote}${shopifyNote}` });
    } catch (e: any) {
      setActionMsg({ type: "err", text: `Lock failed: ${e?.message ?? "unknown error"}` });
    }
    setActionLoading(false);
  };

  const handleResync = async () => {
    if (!selectedClubId) return;
    setActionLoading(true);
    setActionMsg(null);
    try {
      const updates = await getLockedShopifyUpdates(selectedClubId, season);
      if (updates.length === 0) {
        setActionMsg({ type: "ok", text: "No locked allocations with Shopify order data found to re-sync." });
        setActionLoading(false);
        return;
      }
      const sync = await sendNumbersToShopify(updates);
      if (sync.failedToReach) {
        setActionMsg({ type: "err", text: "Re-sync failed: could not reach the server." });
      } else {
        setActionMsg({
          type: sync.errors.length > 0 ? "err" : "ok",
          text: `Re-synced ${sync.updated} Shopify order${sync.updated !== 1 ? "s" : ""} with allocated numbers.${describeSyncErrors(sync.errors)}`,
        });
      }
    } catch (e: any) {
      setActionMsg({ type: "err", text: `Re-sync failed: ${e?.message ?? "unknown"}` });
    }
    setActionLoading(false);
  };

  const setModeNoConfirm = async (mode: PreorderMode) => {
    await supabase.from("clubs").update({ preorder_mode: mode }).eq("id", selectedClubId);
    setClubs(prev => prev.map(c => c.id === selectedClubId ? { ...c, preorder_mode: mode } : c));
  };

  const handleOpenWindow = async () => {
    if (!selectedClubId) return;
    // Orders are saved against the club's active season; with none they're stored without a
    // season and never show up in this manager.
    if (!selectedClub?.active_preorder_season) {
      setActionMsg({
        type: "err",
        text: "Set an active season first (Season → Set as active). Orders are saved to the active season, so without one they won't show up here.",
      });
      return;
    }
    const wc = selectedClub?.widget_config ?? null;
    const isWindowSet = wc?.age_group_mode === "window_set";
    if (isWindowSet && !windowAgeGroup) {
      setActionMsg({ type: "err", text: "Please select an age group for this window before opening." });
      return;
    }
    setActionLoading(true);
    setActionMsg(null);
    const updates: Record<string, unknown> = { preorder_mode: "open" };
    if (isWindowSet && windowAgeGroup) {
      updates.widget_config = { ...(wc ?? {}), current_window_age_group: windowAgeGroup };
    }
    const { error } = await supabase.from("clubs").update(updates).eq("id", selectedClubId);
    if (error) {
      setActionMsg({ type: "err", text: `Failed to open window: ${error.message}` });
    } else {
      const updatedWc = isWindowSet && windowAgeGroup ? { ...(wc ?? {}), current_window_age_group: windowAgeGroup } : wc;
      setClubs(prev => prev.map(c => c.id === selectedClubId ? { ...c, preorder_mode: "open", widget_config: updatedWc as Club["widget_config"] } : c));
      setActionMsg({ type: "ok", text: `Pre-order window opened${isWindowSet && windowAgeGroup ? ` for ${windowAgeGroup}` : ""}.` });
    }
    setActionLoading(false);
  };

  const handleClearRoster = async () => {
    if (!selectedClubId || !season) return;
    const clubName = selectedClub?.name ?? "this club";
    if (!window.confirm(`Delete ALL pre-order records for ${clubName} — season "${season}"?\n\nThis cannot be undone.`)) return;
    setActionLoading(true);
    setActionMsg(null);
    const { error } = await supabase
      .from("preorder_requests")
      .delete()
      .eq("club_id", selectedClubId)
      .eq("season", season);
    if (error) {
      setActionMsg({ type: "err", text: `Delete failed: ${error.message}` });
    } else {
      setRequests([]);
      await loadAvailableSeasons(selectedClubId);
      setActionMsg({ type: "ok", text: `All records for season "${season}" deleted.` });
    }
    setActionLoading(false);
  };

  const handleDeleteRequest = async (id: string, playerName: string) => {
    if (!window.confirm(`Delete pre-order entry for ${playerName}?\n\nThis cannot be undone.`)) return;
    setActionLoading(true);
    setActionMsg(null);
    const { error } = await supabase.from("preorder_requests").delete().eq("id", id);
    if (error) {
      setActionMsg({ type: "err", text: `Delete failed: ${error.message}` });
    } else {
      setRequests(prev => prev.filter(r => r.id !== id));
      setActionMsg({ type: "ok", text: `Deleted entry for ${playerName}.` });
    }
    setActionLoading(false);
  };

  // ── Merge unmatched order into a needs_size player record ──────────────────
  const mergeIntoPlayer = async () => {
    if (!mergingRequest || !mergeTarget) return;
    setMergeBusy(true);
    setMergeError(null);
    try {
      const patch: Record<string, any> = {
        size: mergingRequest.size,
        pref_1: mergingRequest.pref_1,
        pref_2: mergingRequest.pref_2,
        pref_3: mergingRequest.pref_3,
        any_number: mergingRequest.any_number,
        claimed_current: mergingRequest.claimed_current,
        shopify_order_id: mergingRequest.shopify_order_id,
        order_number: mergingRequest.order_number,
        paid_at: mergingRequest.paid_at,
        status: "pending",
      };
      if (!mergeTarget.year_of_birth && mergingRequest.year_of_birth) {
        patch.year_of_birth = mergingRequest.year_of_birth;
      }
      if (!mergeTarget.gender && mergingRequest.gender) {
        patch.gender = mergingRequest.gender;
      }

      const { error: patchErr } = await supabase
        .from("preorder_requests")
        .update(patch)
        .eq("id", mergeTarget.id);
      if (patchErr) throw patchErr;

      const { error: delErr } = await supabase
        .from("preorder_requests")
        .delete()
        .eq("id", mergingRequest.id);
      if (delErr) throw delErr;

      setMergingRequest(null);
      setMergeTarget(null);
      await loadRequests();
      setActionMsg({ type: "ok", text: `Merged order into ${mergeTarget.first_name} ${mergeTarget.last_name}'s record.` });
    } catch (e: unknown) {
      setMergeError(e instanceof Error ? e.message : "Merge failed.");
    } finally {
      setMergeBusy(false);
    }
  };

  // ── Excel export ────────────────────────────────────────────────────────────
  const handleExport = (exportRows?: PreorderRequest[]) => {
    const data = exportRows ?? requests;
    if (data.length === 0) return;
    const clubName = selectedClub?.name ?? "";
    const sheetRows = data.map(r => ({
      request_id: r.id,
      club_name: clubName,
      age_group: r.age_group ?? "",
      first_name: r.first_name,
      last_name: r.last_name,
      year_of_birth: r.year_of_birth,
      gender: r.gender ?? "",
      size: r.size ?? "",
      jersey_name: (r as any).jersey_name ?? "",
      pref_1: r.pref_1 ?? "",
      pref_2: r.pref_2 ?? "",
      pref_3: r.pref_3 ?? "",
      any_number: r.any_number ? "TRUE" : "FALSE",
      claimed_current: r.claimed_current ?? "",
      assigned_number: r.jersey_number_display ?? (r.assigned_number ?? ""),
      status: r.status,
      order_number: r.order_number ?? "",
      paid_at: r.paid_at ? new Date(r.paid_at).toLocaleString() : "",
      admin_notes: "",
    }));
    const ws = XLSX.utils.json_to_sheet(sheetRows, { header: EXPORT_COLUMNS });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Pre-Orders");
    XLSX.writeFile(wb, `preorder_${clubName.replace(/\s+/g, "_")}_${season}.xlsx`);
  };

  // ── Excel import (correction round-trip) ────────────────────────────────────
  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    setImportSuccess(null);

    try {
      const ab = await file.arrayBuffer();
      const wb = XLSX.read(ab, { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: "" });

      // Validate headers
      const firstRow = rawRows[0] ?? {};
      const missingCols = ["request_id", "assigned_number"].filter(c => !(c in firstRow));
      if (missingCols.length > 0) {
        setImportError(`Missing required columns: ${missingCols.join(", ")}. Export a fresh copy and only edit the assigned_number column.`);
        return;
      }

      // Validate all rows first — reject entire import on any error
      const errors: string[] = [];
      for (let i = 0; i < rawRows.length; i++) {
        const err = validateImportRow(rawRows[i], i + 2); // +2: header is row 1
        if (err) errors.push(err);
      }
      if (errors.length > 0) {
        setImportError(`Import rejected — fix the following errors and re-import:\n\n${errors.join("\n")}`);
        return;
      }

      // Collect IDs that exist in our loaded requests (for unknown-ID detection)
      const knownIds = new Set(requests.map(r => r.id));
      const unknownIds = rawRows
        .map((r, i) => ({ id: String(r["request_id"] ?? "").trim(), i }))
        .filter(({ id }) => id && !knownIds.has(id));
      if (unknownIds.length > 0) {
        setImportError(`Import rejected — ${unknownIds.length} unknown request_id(s) found. Only import a spreadsheet exported from this page for this club and season.`);
        return;
      }

      // Apply updates — only rows where assigned_number is non-blank
      const toUpdate = rawRows
        .map(r => ({
          id: String(r["request_id"] ?? "").trim(),
          assigned_number: r["assigned_number"] !== "" && r["assigned_number"] != null ? Number(r["assigned_number"]) : null,
        }))
        .filter(r => r.id && r.assigned_number != null);

      if (toUpdate.length === 0) {
        setImportSuccess("No assigned_number values to apply — nothing changed.");
        return;
      }

      await Promise.all(
        toUpdate.map(u =>
          supabase
            .from("preorder_requests")
            .update({ assigned_number: u.assigned_number, status: "allocated" })
            .eq("id", u.id)
        )
      );

      await loadRequests();
      setImportSuccess(`Applied ${toUpdate.length} number assignment(s) from import.`);
    } catch (e: any) {
      setImportError(`Import failed: ${e?.message ?? "unknown error"}`);
    }

    // Reset file input so the same file can be re-selected
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // ── Active preorder season ──────────────────────────────────────────────────
  const handleSetActiveSeason = async () => {
    if (!selectedClubId || !season) return;
    setSettingActiveSeason(true);
    const { error } = await supabase.from("clubs").update({ active_preorder_season: season }).eq("id", selectedClubId);
    if (error) {
      setActionMsg({ type: "err", text: `Failed to set active season: ${error.message}` });
    } else {
      setClubs(prev => prev.map(c => c.id === selectedClubId ? { ...c, active_preorder_season: season } : c));
      setActionMsg({ type: "ok", text: `Active season set to "${season}". New orders will be tagged to this season.` });
    }
    setSettingActiveSeason(false);
  };

  // ── Allocation type toggle ───────────────────────────────────────────────────
  const setAllocationType = async (type: "fcfs" | "pre_allocated") => {
    if (!selectedClubId) return;
    const { error } = await supabase.from("clubs").update({ allocation_type: type }).eq("id", selectedClubId);
    if (!error) {
      setClubs(prev => prev.map(c => c.id === selectedClubId ? { ...c, allocation_type: type } : c));
    }
  };

  // ── Pre-allocated roster CSV import ─────────────────────────────────────────
  const handleRosterImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setRosterImportError(null);
    setRosterImportSuccess(null);

    try {
      const ab = await file.arrayBuffer();
      const wb = XLSX.read(ab, { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: "" });

      if (rawRows.length === 0) { setRosterImportError("File is empty."); return; }

      const firstRow = rawRows[0] ?? {};
      const required = ["first_name", "last_name", "jersey_number", "year_of_birth"];
      const missing = required.filter(c => !(c in firstRow));
      if (missing.length > 0) {
        setRosterImportError(`Missing required columns: ${missing.join(", ")}. Download the template and use it as the base.`);
        return;
      }

      const errors: string[] = [];
      const parsed: PreallocatedImportRow[] = [];

      rawRows.forEach((row, i) => {
        const rowNum = i + 2;
        const firstName = String(row["first_name"] ?? "").trim();
        const lastName = String(row["last_name"] ?? "").trim();
        const rawJerseyNumber = String(row["jersey_number"] ?? "").trim();
        // Blank or "TBC" = number not decided yet; the club assigns it later.
        const numberTbc = rawJerseyNumber === "" || /^tbc$/i.test(rawJerseyNumber);
        const jerseyNumber = numberTbc ? null : Number(rawJerseyNumber);
        const jerseyNumberDisplay: string | null = rawJerseyNumber === "00" ? "00" : null;
        const rawYob = row["year_of_birth"];
        const yearOfBirth = rawYob !== undefined && rawYob !== null && rawYob !== ""
          ? Number(rawYob) : null;

        if (!firstName) { errors.push(`Row ${rowNum}: first_name is blank.`); return; }
        if (!lastName) { errors.push(`Row ${rowNum}: last_name is blank.`); return; }
        if (jerseyNumber !== null && (!Number.isFinite(jerseyNumber) || !Number.isInteger(jerseyNumber) || jerseyNumber < 0 || jerseyNumber > 99 || jerseyNumber === 69)) {
          errors.push(`Row ${rowNum}: jersey_number "${row["jersey_number"]}" must be 0–99 and not 69.`); return;
        }
        if (yearOfBirth !== null && (!Number.isFinite(yearOfBirth) || yearOfBirth < 1900 || yearOfBirth > 2100)) {
          errors.push(`Row ${rowNum}: year_of_birth "${rawYob}" is not a valid year.`); return;
        }

        parsed.push({
          first_name: firstName,
          last_name: lastName,
          jersey_number: jerseyNumber,
          jersey_number_display: jerseyNumberDisplay,
          year_of_birth: yearOfBirth,
          gender: String(row["gender"] ?? "").trim() || null,
          age_group: String(row["age_group"] ?? "").trim() || null,
          parent_1_name: String(row["parent_1_name"] ?? "").trim() || null,
          parent_1_email: String(row["parent_1_email"] ?? "").trim() || null,
          parent_1_mobile: String(row["parent_1_mobile"] ?? "").trim() || null,
          parent_2_name: String(row["parent_2_name"] ?? "").trim() || null,
          parent_2_email: String(row["parent_2_email"] ?? "").trim() || null,
          parent_2_mobile: String(row["parent_2_mobile"] ?? "").trim() || null,
        });
      });

      if (errors.length > 0) {
        setRosterImportError(`Import rejected — fix the following errors:\n\n${errors.join("\n")}`);
        return;
      }

      const result = await importPreallocatedRoster(selectedClubId, season, parsed, rosterProductType, windowAgeGroup || selectedClub?.widget_config?.current_window_age_group || null);
      await Promise.all([loadRequests(), loadAvailableSeasons(selectedClubId)]);
      const parts = [`Imported ${result.inserted} new + updated ${result.updated} existing records.`];
      if (result.errors.length > 0) parts.push(`${result.errors.length} error(s): ${result.errors.slice(0, 3).join("; ")}`);
      setRosterImportSuccess(parts.join(" "));
    } catch (e: any) {
      setRosterImportError(`Import failed: ${e?.message ?? "unknown error"}`);
    }

    if (rosterFileInputRef.current) rosterFileInputRef.current.value = "";
    setRosterProductType("");
  };

  const handleDownloadRosterTemplate = () => {
    const headers = ["first_name", "last_name", "jersey_number", "year_of_birth", "gender", "age_group", "parent_1_name", "parent_1_email", "parent_1_mobile", "parent_2_name", "parent_2_email", "parent_2_mobile"];
    // jersey_number stored as string "6" so Excel keeps it as text — preserves "00" when uploaded back.
    const example = { first_name: "Jordan", last_name: "Smith", jersey_number: "6", year_of_birth: 2008, gender: "Female", age_group: "U18", parent_1_name: "Alex Smith", parent_1_email: "alex.smith@email.com", parent_1_mobile: "0400000000", parent_2_name: "", parent_2_email: "", parent_2_mobile: "" };
    const ws = XLSX.utils.json_to_sheet([example], { header: headers });
    // Force jersey_number column (C) to text format so Excel treats the entire column as text,
    // preventing it from converting "00" to 0 when users enter it.
    const jerseyNumColIdx = headers.indexOf("jersey_number");
    const range = XLSX.utils.decode_range(ws["!ref"] ?? "A1:L2");
    for (let r = range.s.r; r <= range.e.r; r++) {
      const addr = XLSX.utils.encode_cell({ r, c: jerseyNumColIdx });
      if (ws[addr]) ws[addr].z = "@";
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Roster");
    XLSX.writeFile(wb, "preallocated_roster_template.xlsx");
  };

  // ── Inline edit handlers ────────────────────────────────────────────────────
  const handleStartEdit = (r: PreorderRequest) => {
    setEditingRowId(r.id);
    setEditDraft({
      first_name: r.first_name ?? "",
      last_name: r.last_name ?? "",
      year_of_birth: r.year_of_birth ?? "",
      gender: r.gender ?? "",
      age_group: r.age_group ?? "",
      size: r.size ?? "",
      assigned_number: (r as any).jersey_number_display ?? (r.assigned_number != null ? String(r.assigned_number) : ""),
      jersey_name: (r as any).jersey_name ?? "",
      status: r.status ?? "pending",
    });
    setEditError(null);
  };

  const handleCancelEdit = () => {
    setEditingRowId(null);
    setEditDraft({});
    setEditError(null);
  };

  const handleSaveEdit = async () => {
    if (!editingRowId) return;
    setEditSaving(true);
    setEditError(null);
    const { assigned_number, jersey_number_display } = parseJerseyNumberInput(String(editDraft.assigned_number ?? ""));
    const patch: Record<string, any> = {
      first_name: editDraft.first_name || null,
      last_name: editDraft.last_name || null,
      year_of_birth: editDraft.year_of_birth !== "" ? Number(editDraft.year_of_birth) : null,
      gender: editDraft.gender || null,
      age_group: editDraft.age_group || null,
      size: editDraft.size || null,
      assigned_number,
      jersey_number_display,
      jersey_name: editDraft.jersey_name || null,
      status: editDraft.status || "pending",
    };
    const { error } = await supabase.from("preorder_requests").update(patch).eq("id", editingRowId);
    setEditSaving(false);
    if (error) { setEditError(error.message); return; }
    setEditingRowId(null);
    await loadRequests();
  };

  // ── Add row handlers ─────────────────────────────────────────────────────────
  const handleStartAddRow = () => {
    setAddingRow(true);
    setNewRowDraft({ first_name: "", last_name: "", year_of_birth: "", gender: "", age_group: windowAgeGroup || selectedClub?.widget_config?.current_window_age_group || "", product_type: rosterProductType || "", size: "", assigned_number: "", jersey_name: "", status: "" });
    setNewRowError(null);
    setEditingRowId(null);
  };

  const handleCancelAddRow = () => {
    setAddingRow(false);
    setNewRowDraft({});
    setNewRowError(null);
  };

  const handleSaveNewRow = async () => {
    if (!selectedClubId) return;
    if (!newRowDraft.first_name?.trim() || !newRowDraft.last_name?.trim()) {
      setNewRowError("First name and last name are required.");
      return;
    }
    setNewRowSaving(true);
    setNewRowError(null);
    const { assigned_number, jersey_number_display } = parseJerseyNumberInput(String(newRowDraft.assigned_number ?? ""));
    const hasNumber = assigned_number != null;
    const isPreAllocated = selectedClub?.allocation_type === "pre_allocated";
    // The widget lookup filters on product_type and only finds needs_size/allocated rows,
    // so a pre-allocated manual add without either would never be found by the player.
    if (isPreAllocated && !newRowDraft.product_type) {
      setNewRowSaving(false);
      setNewRowError("Choose a product type (Mens/Womens) — the widget lookup matches on it.");
      return;
    }
    const defaultStatus = isPreAllocated ? (newRowDraft.size ? "allocated" : "needs_size") : (hasNumber ? "allocated" : "pending");
    const row: Record<string, any> = {
      club_id: selectedClubId,
      season,
      first_name: newRowDraft.first_name.trim(),
      last_name: newRowDraft.last_name.trim(),
      year_of_birth: newRowDraft.year_of_birth !== "" ? Number(newRowDraft.year_of_birth) : null,
      gender: newRowDraft.gender || null,
      age_group: newRowDraft.age_group || null,
      product_type: newRowDraft.product_type || null,
      size: newRowDraft.size || null,
      assigned_number,
      jersey_number_display,
      jersey_name: newRowDraft.jersey_name || (isPreAllocated ? newRowDraft.last_name.trim().toUpperCase() : null),
      status: newRowDraft.status || defaultStatus,
    };
    const { error } = await supabase.from("preorder_requests").insert(row);
    setNewRowSaving(false);
    if (error) { setNewRowError(error.message); return; }
    setAddingRow(false);
    setNewRowDraft({});
    await loadRequests();
  };

  // ── Counts ──────────────────────────────────────────────────────────────────
  const counts = {
    pending: requests.filter(r => r.status === "pending").length,
    allocated: requests.filter(r => r.status === "allocated").length,
    overflow: requests.filter(r => r.status === "overflow").length,
    locked: requests.filter(r => r.status === "locked").length,
    needs_size: requests.filter(r => r.status === "needs_size").length,
    unmatched: requests.filter(r => r.status === "unmatched").length,
    total: requests.length,
  };

  const toggleFilter = (status: string) => {
    setStatusFilters(prev => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  };

  const handleSort = (col: SortColumn) => {
    if (sortColumn === col) {
      setSortDir(d => d === "asc" ? "desc" : "asc");
    } else {
      setSortColumn(col);
      setSortDir("asc");
    }
  };

  const ageGroupOptions = React.useMemo(() => {
    const groups = new Set(requests.map(r => r.age_group).filter(Boolean) as string[]);
    return Array.from(groups).sort();
  }, [requests]);

  // Every field shown in (or near) the table, flattened into one lowercase blob per row —
  // covers the player's name, order #, YOB, gender, age group, size, preferred/claimed/
  // assigned jersey numbers, jersey name, status, and paid date, so one search box can
  // match any of them.
  const searchTextFor = (r: PreorderRequest): string => {
    const paidAtText = r.paid_at
      ? new Date(r.paid_at).toLocaleString("en-AU", { timeZone: "Australia/Brisbane", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
      : "";
    return [
      r.first_name, r.last_name, r.order_number, r.year_of_birth, r.gender, r.age_group, r.size,
      r.any_number ? "any" : null,
      r.pref_1, r.pref_2, r.pref_3, r.claimed_current,
      r.assigned_number, r.jersey_number_display, (r as any).jersey_name,
      r.status, paidAtText,
    ].filter(v => v != null && v !== "").join(" ").toLowerCase();
  };

  const filteredRequests = React.useMemo(() => {
    let rows = requests;
    if (statusFilters.size > 0) rows = rows.filter(r => statusFilters.has(r.status));
    if (ageGroupFilter) rows = rows.filter(r => r.age_group === ageGroupFilter);
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      rows = rows.filter(r => {
        const text = searchTextFor(r);
        return terms.every(t => text.includes(t));
      });
    }
    return rows;
  }, [requests, statusFilters, ageGroupFilter, searchQuery]);

  const displayRequests = React.useMemo(() => {
    const rows = [...filteredRequests];
    if (sortColumn === "index") {
      return rows.sort((a, b) => requests.indexOf(a) - requests.indexOf(b));
    }
    const mul = sortDir === "asc" ? 1 : -1;
    return rows.sort((a, b) => {
      let av: any, bv: any;
      switch (sortColumn) {
        case "player":
          av = `${a.last_name ?? ""} ${a.first_name ?? ""}`.trim().toLowerCase();
          bv = `${b.last_name ?? ""} ${b.first_name ?? ""}`.trim().toLowerCase();
          break;
        case "yob":      av = a.year_of_birth ?? 9999;          bv = b.year_of_birth ?? 9999;          break;
        case "gender":   av = a.gender ?? "";                   bv = b.gender ?? "";                   break;
        case "age_group":av = a.age_group ?? "";                bv = b.age_group ?? "";                break;
        case "size":     av = a.size ?? "";                     bv = b.size ?? "";                     break;
        case "assigned_number": av = a.assigned_number ?? -1;  bv = b.assigned_number ?? -1;          break;
        case "status":   av = a.status ?? "";                   bv = b.status ?? "";                   break;
        case "paid_at":  av = a.paid_at ?? "";                  bv = b.paid_at ?? "";                  break;
        default: return 0;
      }
      if (av < bv) return -1 * mul;
      if (av > bv) return  1 * mul;
      return 0;
    });
  }, [filteredRequests, requests, sortColumn, sortDir]);

  const mode = selectedClub?.preorder_mode ?? "off";
  const showJerseyName = selectedClub?.widget_config?.collect_surname === true;

  return (
    <div>
      {/* Header */}
      <div className="flex items-center gap-3 mb-6">
        <ClipboardList size={28} className="text-brand-600" />
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Pre-Order Manager</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Manage pre-order windows, run FCFS number allocation, and import/export correction spreadsheets.
          </p>
        </div>
      </div>

      {/* Club + Season selectors */}
      <div className="flex flex-wrap gap-4 mb-6">
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Club</label>
          <select
            value={selectedClubId}
            onChange={e => setSelectedClubId(e.target.value)}
            disabled={loadingClubs}
            className="border rounded px-3 py-2 min-w-[200px]"
          >
            {loadingClubs && <option>Loading…</option>}
            {!loadingClubs && clubs.map(c => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.preorder_mode !== "off" ? ` (${MODE_BADGE[c.preorder_mode].label})` : ""}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Season</label>
          <div className="flex items-center gap-2 flex-wrap">
            {availableSeasons.length > 0 && !addingNewSeason ? (
              <select
                value={season}
                onChange={e => setSeason(e.target.value)}
                className="border rounded px-3 py-2 min-w-[140px]"
              >
                {availableSeasons.map(s => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            ) : !addingNewSeason ? (
              <span className="text-sm text-gray-400 italic">No seasons yet</span>
            ) : null}
            {selectedClubId && season && !addingNewSeason && (
              <button
                type="button"
                onClick={handleSetActiveSeason}
                disabled={settingActiveSeason || selectedClub?.active_preorder_season === season}
                className="px-3 py-2 text-sm rounded border font-medium disabled:opacity-50 disabled:cursor-not-allowed bg-green-50 border-green-400 text-green-700 hover:bg-green-100"
                title="New orders from Shopify will be tagged to this season"
              >
                {selectedClub?.active_preorder_season === season ? "✓ Active season" : settingActiveSeason ? "Setting…" : "Set as active"}
              </button>
            )}
            {addingNewSeason ? (
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={newSeasonInput}
                  onChange={e => setNewSeasonInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter" && newSeasonInput.trim()) {
                      const s = newSeasonInput.trim();
                      setAvailableSeasons(prev => prev.includes(s) ? prev : [s, ...prev]);
                      setSeason(s);
                      setNewSeasonInput("");
                      setAddingNewSeason(false);
                    }
                    if (e.key === "Escape") { setAddingNewSeason(false); setNewSeasonInput(""); }
                  }}
                  autoFocus
                  placeholder="e.g. 2027 U18"
                  className="border rounded px-3 py-2 w-36"
                />
                <button
                  type="button"
                  onClick={() => {
                    const s = newSeasonInput.trim();
                    if (!s) return;
                    setAvailableSeasons(prev => prev.includes(s) ? prev : [s, ...prev]);
                    setSeason(s);
                    setNewSeasonInput("");
                    setAddingNewSeason(false);
                  }}
                  className="px-3 py-2 bg-brand-600 text-white rounded text-sm font-medium hover:bg-brand-700"
                >Add</button>
                <button
                  type="button"
                  onClick={() => { setAddingNewSeason(false); setNewSeasonInput(""); }}
                  className="px-2 py-2 text-gray-400 hover:text-gray-600 text-sm"
                >✕</button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setAddingNewSeason(true)}
                className="px-3 py-2 border border-dashed border-gray-400 text-gray-600 rounded text-sm hover:bg-gray-50"
                title="Add new season / age group"
              >+ New</button>
            )}
          </div>
        </div>
        <div className="flex items-end">
          <button
            type="button"
            onClick={loadRequests}
            disabled={loadingRequests}
            className="flex items-center gap-1 px-3 py-2 border rounded text-sm text-gray-600 hover:bg-gray-50"
          >
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>
      </div>

      {/* Mode status card */}
      {selectedClub && (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5 mb-6">
          <div className="flex flex-wrap items-center gap-4 mb-4">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-gray-700">Pre-Order Window:</span>
              <span className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold border ${MODE_BADGE[mode].className}`}>
                {MODE_BADGE[mode].label}
              </span>
            </div>
            {selectedClub?.widget_config?.age_group_mode === "window_set" && (
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-gray-700">Age Group:</span>
                {mode === "open" && selectedClub.widget_config?.current_window_age_group ? (
                  <span className="px-2.5 py-0.5 bg-indigo-100 text-indigo-800 rounded-full text-xs font-semibold">
                    {selectedClub.widget_config.current_window_age_group}
                  </span>
                ) : (
                  <select
                    value={windowAgeGroup}
                    onChange={e => setWindowAgeGroup(e.target.value)}
                    className={`border rounded px-2 py-1 text-xs ${!windowAgeGroup ? "border-amber-400" : ""}`}
                  >
                    <option value="">— Select before opening —</option>
                    {(selectedClub.widget_config?.age_groups ?? []).map(g => (
                      <option key={g.label} value={g.label}>{g.label}</option>
                    ))}
                  </select>
                )}
              </div>
            )}
          </div>

          {/* Count summary */}
          {counts.total > 0 && (
            <div className="flex flex-wrap gap-4 mb-4 text-sm">
              <span className="text-gray-600">Total: <strong>{counts.total}</strong></span>
              {selectedClub?.allocation_type === "pre_allocated" ? (
                <>
                  <span className="text-amber-700">Awaiting size: <strong>{counts.needs_size}</strong></span>
                  <span className="text-emerald-700">Size confirmed: <strong>{counts.allocated}</strong></span>
                  {counts.unmatched > 0 && <span className="text-purple-700">Unmatched: <strong>{counts.unmatched}</strong></span>}
                </>
              ) : (
                <>
                  <span className="text-gray-600">Pending: <strong>{counts.pending}</strong></span>
                  <span className="text-emerald-700">Allocated: <strong>{counts.allocated}</strong></span>
                  {counts.overflow > 0 && <span className="text-red-700">Overflow: <strong>{counts.overflow}</strong></span>}
                </>
              )}
              {counts.locked > 0 && <span className="text-blue-700">Locked: <strong>{counts.locked}</strong></span>}
            </div>
          )}

          {/* Action buttons — linear 4-step workflow */}
          <div className="flex flex-wrap gap-3">

            {/* Step 0: open the window */}
            {(mode === "off" || mode === "closed" || mode === "locked") && (
              <button
                type="button"
                onClick={handleOpenWindow}
                disabled={actionLoading}
                className="flex items-center gap-2 px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-medium hover:bg-green-700 disabled:opacity-50"
              >
                <Unlock size={15} />
                {mode === "off" ? "Open Pre-Order Window" : "Re-Open Window"}
              </button>
            )}

            {/* Re-sync: push allocated numbers to Shopify again (locked state only) */}
            {mode === "locked" && (
              <button
                type="button"
                onClick={handleResync}
                disabled={actionLoading}
                className="flex items-center gap-2 px-4 py-2 bg-gray-600 text-white rounded-lg text-sm font-medium hover:bg-gray-700 disabled:opacity-50"
              >
                <RefreshCw size={15} />
                Re-sync Shopify Orders
              </button>
            )}

            {/* Step 1: close the window (taking orders → closed) */}
            {mode === "open" && (
              <button
                type="button"
                onClick={() => setMode("closed")}
                disabled={actionLoading}
                className="flex items-center gap-2 px-4 py-2 bg-brand-600 text-white rounded-lg text-sm font-medium hover:bg-brand-700 disabled:opacity-50"
              >
                <Lock size={15} />
                Close Pre-Orders
              </button>
            )}

            {/* Pre-allocated: import roster (shown when mode is open or closed, not locked) */}
            {selectedClub?.allocation_type === "pre_allocated" && mode !== "locked" && mode !== "off" && (
              <>
                <select
                  value={rosterProductType}
                  onChange={e => setRosterProductType(e.target.value as "" | "unisex" | "mens" | "womens")}
                  className={`border rounded px-2 py-2 text-xs ${rosterProductType === "" ? "text-gray-400 border-red-300" : "text-gray-700"}`}
                  title="Select product type before importing"
                >
                  <option value="" disabled>— Select product type —</option>
                  <option value="unisex">Unisex</option>
                  <option value="mens">Mens</option>
                  <option value="womens">Womens</option>
                </select>
                <label className={`flex items-center gap-2 px-4 py-2 border rounded-lg text-sm font-medium transition-colors ${rosterProductType === "" ? "border-gray-200 text-gray-400 bg-gray-50 cursor-not-allowed pointer-events-none" : "border-amber-400 text-amber-800 bg-amber-50 hover:bg-amber-100 cursor-pointer"}`}>
                  <Upload size={15} />
                  Import Pre-Allocated Roster
                  <input
                    ref={rosterFileInputRef}
                    type="file"
                    accept=".xlsx,.xls,.csv"
                    onChange={handleRosterImport}
                    disabled={rosterProductType === ""}
                    className="hidden"
                  />
                </label>
                <button
                  type="button"
                  onClick={handleDownloadRosterTemplate}
                  className="flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50"
                >
                  <Download size={15} />
                  Download Template
                </button>
              </>
            )}

            {/* Pre-allocated: lock when all sizes confirmed */}
            {selectedClub?.allocation_type === "pre_allocated" && mode === "closed" && counts.needs_size === 0 && counts.allocated > 0 && (
              <button
                type="button"
                onClick={handleLock}
                disabled={actionLoading}
                className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
              >
                <Lock size={15} />
                Confirm &amp; Write to Orders
                <span className="ml-1 bg-white/20 px-1.5 rounded-full">{counts.allocated}</span>
              </button>
            )}

            {/* Pre-allocated: waiting on sizes message */}
            {selectedClub?.allocation_type === "pre_allocated" && mode === "closed" && counts.needs_size > 0 && (
              <span className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                Waiting on {counts.needs_size} player{counts.needs_size !== 1 ? "s" : ""} to confirm their size before you can finalise.
              </span>
            )}

            {/* Step 2: run FCFS + auto-download report for club review.
                Shown whenever the window is closed in FCFS mode and orders are waiting for a number
                (counts.pending). It used to also require that nothing in the season was allocated yet,
                which hid it for a club whose season already held earlier allocated rounds (Logan Thunder:
                U16/U18 pre-allocated rows, then a U14 round) and for any late order after a first run.
                The allocation only touches pending rows and treats allocated ones as taken. */}
            {selectedClub?.allocation_type !== "pre_allocated" && mode === "closed" && counts.pending > 0 && (
              <button
                type="button"
                onClick={handleGenerateReport}
                disabled={actionLoading}
                className="flex items-center gap-2 px-4 py-2 bg-brand-600 text-white rounded-lg text-sm font-medium hover:bg-brand-700 disabled:opacity-50"
              >
                <Play size={15} />
                Generate Allocation Report
                <span className="ml-1 bg-white/20 px-1.5 rounded-full">{counts.pending}</span>
              </button>
            )}

            {/* Steps 3 & 4: shown once FCFS allocation has been run */}
            {selectedClub?.allocation_type !== "pre_allocated" && mode === "closed" && (counts.allocated > 0 || counts.overflow > 0) && (
              <>
                {/* Step 3: upload the club's approved/corrected report */}
                <label className="flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50 cursor-pointer">
                  <Upload size={15} />
                  Upload Approved Report
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx,.xls"
                    onChange={handleImportFile}
                    className="hidden"
                  />
                </label>

                {/* Step 4: lock, write to players/inventory, and update Shopify orders */}
                <button
                  type="button"
                  onClick={handleLock}
                  disabled={actionLoading}
                  className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
                >
                  <Lock size={15} />
                  Confirm &amp; Write to Orders
                </button>
              </>
            )}

            {/* Re-download report — available whenever there are requests */}
            {requests.length > 0 && mode !== "off" && (
              <button
                type="button"
                onClick={() => handleExport()}
                className="flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50"
              >
                <Download size={15} />
                {mode === "open" ? "Export Current Requests" : "Re-download Report"}
              </button>
            )}

            {/* Check the orders against the team list(s) the club sends afterwards (read-only) */}
            {requests.length > 0 && (
              <button
                type="button"
                onClick={() => setShowTeamListCheck(true)}
                className="flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50"
              >
                <ClipboardCheck size={15} />
                Check Against Team List
              </button>
            )}

            {/* Add Player — manual entry for players added after initial import */}
            <button
              type="button"
              onClick={handleStartAddRow}
              disabled={addingRow || !!editingRowId}
              className="flex items-center gap-2 px-4 py-2 border border-indigo-300 text-indigo-700 bg-indigo-50 rounded-lg text-sm font-medium hover:bg-indigo-100 disabled:opacity-50"
            >
              <Plus size={15} />
              Add Player
            </button>

            {/* Delete Season — always available when there's data */}
            {requests.length > 0 && (
              <button
                type="button"
                onClick={handleClearRoster}
                disabled={actionLoading}
                className="flex items-center gap-2 px-4 py-2 border border-red-300 text-red-700 bg-red-50 rounded-lg text-sm font-medium hover:bg-red-100 disabled:opacity-50"
              >
                <Trash2 size={15} />
                Delete Season
              </button>
            )}

          </div>

          {/* Action result */}
          {actionMsg && (
            <div className={`mt-4 p-3 rounded text-sm ${actionMsg.type === "ok" ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800"}`}>
              {actionMsg.text}
            </div>
          )}
          {importError && (
            <div className="mt-4 p-3 rounded text-sm bg-red-50 text-red-800 whitespace-pre-wrap">
              {importError}
            </div>
          )}
          {importSuccess && (
            <div className="mt-4 p-3 rounded text-sm bg-green-50 text-green-800">
              {importSuccess}
            </div>
          )}
          {rosterImportError && (
            <div className="mt-4 p-3 rounded text-sm bg-red-50 text-red-800 whitespace-pre-wrap">
              {rosterImportError}
            </div>
          )}
          {rosterImportSuccess && (
            <div className="mt-4 p-3 rounded text-sm bg-green-50 text-green-800">
              {rosterImportSuccess}
            </div>
          )}
        </div>
      )}

      {/* Requests table */}
      {loadingRequests && <SkeletonTable rows={6} cols={8} />}

      {loadError && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800">
          {loadError}
        </div>
      )}

      {!loadingRequests && !loadError && requests.length === 0 && selectedClubId && (
        <EmptyState
          icon={ClipboardList}
          title="No pre-order requests yet"
          description={mode === "open" ? "Requests appear here as customers submit their preferences." : "Open the pre-order window to start collecting preferences."}
        />
      )}

      {!loadingRequests && (requests.length > 0 || addingRow) && (
        <div className="bg-white rounded-xl shadow-sm border border-gray-200">
          <div className="px-4 py-2 border-b flex flex-wrap items-center gap-x-6 gap-y-2">
            <span className="text-xs text-gray-500">
              {statusFilters.size === 0 && !ageGroupFilter && !searchQuery.trim()
                ? <>{requests.length} request{requests.length !== 1 ? "s" : ""} · sorted by payment time (earliest = highest FCFS priority)</>
                : <><strong>{filteredRequests.length}</strong> of {requests.length} request{requests.length !== 1 ? "s" : ""}</>
              }
            </span>
            <div className="relative">
              <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="Search player, number, YOB, gender, age group, size…"
                className="text-xs border border-gray-300 rounded pl-7 pr-7 py-1 w-72 text-gray-700 bg-white"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                  title="Clear search"
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {FILTER_OPTIONS.map(opt => {
                const active = statusFilters.has(opt.status);
                return (
                  <label key={opt.status} className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={() => toggleFilter(opt.status)}
                      className="rounded accent-brand-600"
                    />
                    <span className={`text-xs font-medium px-2 py-0.5 rounded-full border ${active ? opt.activeClass : "text-gray-500 border-transparent"}`}>
                      {opt.label}
                    </span>
                  </label>
                );
              })}
              {ageGroupOptions.length > 0 && (
                <select
                  value={ageGroupFilter}
                  onChange={e => setAgeGroupFilter(e.target.value)}
                  className="text-xs border border-gray-300 rounded px-2 py-0.5 text-gray-700 bg-white"
                >
                  <option value="">All age groups</option>
                  {ageGroupOptions.map(ag => (
                    <option key={ag} value={ag}>{ag}</option>
                  ))}
                </select>
              )}
            </div>
          </div>
          <div className="overflow-x-auto">
          <table className="min-w-full text-xs">
            <thead className="bg-gray-50 sticky top-0 z-10">
              <tr>
                {(() => {
                  const Th = ({ col, children }: { col: SortColumn; children: React.ReactNode }) => {
                    const active = sortColumn === col;
                    return (
                      <th
                        className="px-3 py-2 text-left font-semibold cursor-pointer select-none whitespace-nowrap hover:bg-gray-100 transition-colors"
                        onClick={() => handleSort(col)}
                      >
                        <span className="inline-flex items-center gap-1">
                          {children}
                          <span className={`text-[10px] leading-none ${active ? "text-brand-600" : "text-gray-300"}`}>
                            {active ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
                          </span>
                        </span>
                      </th>
                    );
                  };
                  return (
                    <>
                      <Th col="index">#</Th>
                      <Th col="player">Player</Th>
                      <Th col="yob">YOB</Th>
                      <Th col="gender">Gender</Th>
                      <Th col="age_group">Age Group</Th>
                      <Th col="size">Size</Th>
                      <th className="px-3 py-2 text-left font-semibold">Preferences</th>
                      <Th col="assigned_number">Assigned #</Th>
                      {showJerseyName && <th className="px-3 py-2 text-left font-semibold">Jersey Name</th>}
                      <Th col="status">Status</Th>
                      <Th col="paid_at">Paid At</Th>
                      <th className="px-3 py-2"></th>
                    </>
                  );
                })()}
              </tr>
            </thead>
            <tbody>
              {displayRequests.length === 0 && !addingRow && (
                <tr>
                  <td colSpan={showJerseyName ? 12 : 11} className="px-4 py-6 text-center text-sm text-gray-400">
                    {searchQuery.trim() ? "No rows match your search." : <>No rows match the selected filter{statusFilters.size !== 1 ? "s" : ""}.</>}
                  </td>
                </tr>
              )}
              {displayRequests.map((r) => {
                const idx = requests.indexOf(r);
                return (
                <tr key={r.id} className={`border-t border-gray-100 ${editingRowId === r.id ? "bg-amber-50" : "odd:bg-white even:bg-gray-50"}`}>
                  <td className="px-3 py-2 text-gray-400">{idx + 1}</td>
                  <td className="px-3 py-2 font-medium">
                    {editingRowId === r.id ? (
                      <div className="flex flex-col gap-0.5">
                        <input type="text" value={editDraft.first_name ?? ""} onChange={e => setEditDraft(d => ({ ...d, first_name: e.target.value }))} className="border rounded px-1 py-0.5 text-xs w-28" placeholder="First name" />
                        <input type="text" value={editDraft.last_name ?? ""} onChange={e => setEditDraft(d => ({ ...d, last_name: e.target.value }))} className="border rounded px-1 py-0.5 text-xs w-28" placeholder="Last name" />
                      </div>
                    ) : (
                      <>
                        {r.first_name} {r.last_name}
                        {r.order_number && <span className="ml-1 text-gray-400">#{r.order_number}</span>}
                      </>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {editingRowId === r.id ? (
                      <input type="number" value={editDraft.year_of_birth ?? ""} onChange={e => setEditDraft(d => ({ ...d, year_of_birth: e.target.value }))} className="border rounded px-1 py-0.5 text-xs w-16" placeholder="YOB" />
                    ) : r.year_of_birth}
                  </td>
                  <td className="px-3 py-2">
                    {editingRowId === r.id ? (
                      <select value={editDraft.gender ?? ""} onChange={e => setEditDraft(d => ({ ...d, gender: e.target.value }))} className="border rounded px-1 py-0.5 text-xs">
                        <option value="">—</option>
                        <option value="Male">Male</option>
                        <option value="Female">Female</option>
                      </select>
                    ) : (r.gender ?? "—")}
                  </td>
                  <td className="px-3 py-2">
                    {editingRowId === r.id ? (
                      <input type="text" value={editDraft.age_group ?? ""} onChange={e => setEditDraft(d => ({ ...d, age_group: e.target.value }))} className="border rounded px-1 py-0.5 text-xs w-16" placeholder="U14" />
                    ) : (r.age_group ?? "—")}
                  </td>
                  <td className="px-3 py-2">
                    {editingRowId === r.id ? (
                      <input type="text" value={editDraft.size ?? ""} onChange={e => setEditDraft(d => ({ ...d, size: e.target.value }))} className="border rounded px-1 py-0.5 text-xs w-14" placeholder="M" />
                    ) : r.size}
                  </td>
                  <td className="px-3 py-2">
                    {r.any_number ? (
                      <span className="italic text-gray-500">Any</span>
                    ) : (
                      <span>
                        {[r.pref_1, r.pref_2, r.pref_3]
                          .filter(p => p != null)
                          .map((p, i) => <span key={i} className="mr-1">#{p}</span>)}
                      </span>
                    )}
                    {r.claimed_current != null && (
                      <span className="ml-1 text-purple-700">(reclaim #{r.claimed_current})</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {editingRowId === r.id ? (
                      <input type="text" value={editDraft.assigned_number ?? ""} onChange={e => setEditDraft(d => ({ ...d, assigned_number: e.target.value }))} className="border rounded px-1 py-0.5 text-xs w-14" placeholder="#" />
                    ) : (
                      r.assigned_number != null
                        ? <span className="font-bold text-brand-700">#{r.jersey_number_display ?? r.assigned_number}</span>
                        : <span className="text-gray-400">—</span>
                    )}
                  </td>
                  {showJerseyName && (
                    <td className="px-3 py-2 font-medium text-gray-800">
                      {editingRowId === r.id ? (
                        <input type="text" value={editDraft.jersey_name ?? ""} onChange={e => setEditDraft(d => ({ ...d, jersey_name: e.target.value }))} className="border rounded px-1 py-0.5 text-xs w-24" placeholder="Name on jersey" />
                      ) : ((r as any).jersey_name ?? <span className="text-gray-400">—</span>)}
                    </td>
                  )}
                  <td className="px-3 py-2">
                    {editingRowId === r.id ? (
                      <select value={editDraft.status ?? "pending"} onChange={e => setEditDraft(d => ({ ...d, status: e.target.value }))} className="border rounded px-1 py-0.5 text-xs">
                        <option value="pending">pending</option>
                        <option value="needs_size">needs size</option>
                        <option value="allocated">allocated</option>
                        <option value="overflow">overflow</option>
                        <option value="locked">locked</option>
                        <option value="unmatched">unmatched</option>
                      </select>
                    ) : (
                      <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${STATUS_BADGE[r.status] ?? ""}`}>
                        {r.status === "needs_size" ? "needs size" : r.status === "unmatched" ? "unmatched ⚠" : r.status}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                    {r.paid_at ? new Date(r.paid_at).toLocaleString("en-AU", { timeZone: "Australia/Brisbane", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—"}
                  </td>
                  <td className="px-3 py-2">
                    {editingRowId === r.id ? (
                      <div className="flex items-center gap-1">
                        <button type="button" onClick={handleSaveEdit} disabled={editSaving} className="text-green-600 hover:text-green-800 disabled:opacity-40" title="Save changes">
                          <Check size={13} />
                        </button>
                        <button type="button" onClick={handleCancelEdit} disabled={editSaving} className="text-gray-400 hover:text-gray-600 disabled:opacity-40" title="Cancel edit">
                          <X size={13} />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1">
                        {r.status === "unmatched" && (
                          <button type="button" onClick={() => { setMergingRequest(r); setMergeTarget(null); setMergeError(null); }} disabled={actionLoading || !!editingRowId} className="text-purple-400 hover:text-purple-700 disabled:opacity-40" title="Link this order to a player">
                            <GitMerge size={13} />
                          </button>
                        )}
                        <button type="button" onClick={() => handleStartEdit(r)} disabled={!!editingRowId || actionLoading} className="text-blue-400 hover:text-blue-700 disabled:opacity-40" title="Edit this entry">
                          <Pencil size={13} />
                        </button>
                        <button type="button" onClick={() => handleDeleteRequest(r.id, `${r.first_name} ${r.last_name}`)} disabled={actionLoading || !!editingRowId} className="text-red-400 hover:text-red-700 disabled:opacity-40" title="Delete this entry">
                          <Trash2 size={13} />
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
                );
              })}
              {addingRow && (
                <tr className="border-t-2 border-indigo-300 bg-indigo-50">
                  <td className="px-3 py-2 text-indigo-400 font-medium text-xs">New</td>
                  <td className="px-3 py-2">
                    <div className="flex flex-col gap-0.5">
                      <input type="text" value={newRowDraft.first_name ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, first_name: e.target.value }))} placeholder="First name" className="border rounded px-1 py-0.5 text-xs w-28" autoFocus />
                      <input type="text" value={newRowDraft.last_name ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, last_name: e.target.value }))} placeholder="Last name" className="border rounded px-1 py-0.5 text-xs w-28" />
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <input type="number" value={newRowDraft.year_of_birth ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, year_of_birth: e.target.value }))} placeholder="YOB" className="border rounded px-1 py-0.5 text-xs w-16" />
                  </td>
                  <td className="px-3 py-2">
                    <select value={newRowDraft.gender ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, gender: e.target.value }))} className="border rounded px-1 py-0.5 text-xs">
                      <option value="">—</option>
                      <option value="Male">Male</option>
                      <option value="Female">Female</option>
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <select value={newRowDraft.product_type ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, product_type: e.target.value }))} className={`border rounded px-1 py-0.5 text-xs ${!newRowDraft.product_type ? "border-amber-400" : ""}`}>
                      <option value="">— type —</option>
                      <option value="mens">Mens</option>
                      <option value="womens">Womens</option>
                      <option value="unisex">Unisex</option>
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <input type="text" value={newRowDraft.age_group ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, age_group: e.target.value }))} placeholder="U14" className="border rounded px-1 py-0.5 text-xs w-16" />
                  </td>
                  <td className="px-3 py-2">
                    <input type="text" value={newRowDraft.size ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, size: e.target.value }))} placeholder="M" className="border rounded px-1 py-0.5 text-xs w-14" />
                  </td>
                  <td className="px-3 py-2 text-gray-400 text-[11px] italic">—</td>
                  <td className="px-3 py-2">
                    <input type="text" value={newRowDraft.assigned_number ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, assigned_number: e.target.value }))} placeholder="#" className="border rounded px-1 py-0.5 text-xs w-14" />
                  </td>
                  {showJerseyName && (
                    <td className="px-3 py-2">
                      <input type="text" value={newRowDraft.jersey_name ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, jersey_name: e.target.value }))} placeholder="Name on jersey" className="border rounded px-1 py-0.5 text-xs w-24" />
                    </td>
                  )}
                  <td className="px-3 py-2">
                    <select value={newRowDraft.status ?? ""} onChange={e => setNewRowDraft(d => ({ ...d, status: e.target.value }))} className="border rounded px-1 py-0.5 text-xs">
                      <option value="">auto</option>
                      <option value="pending">pending</option>
                      <option value="needs_size">needs size</option>
                      <option value="allocated">allocated</option>
                      <option value="overflow">overflow</option>
                      <option value="unmatched">unmatched</option>
                    </select>
                  </td>
                  <td className="px-3 py-2 text-gray-400">—</td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <button type="button" onClick={handleSaveNewRow} disabled={newRowSaving} className="text-green-600 hover:text-green-800 disabled:opacity-40" title="Save new player">
                        <Check size={13} />
                      </button>
                      <button type="button" onClick={handleCancelAddRow} disabled={newRowSaving} className="text-gray-400 hover:text-gray-600 disabled:opacity-40" title="Cancel">
                        <X size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
        </div>
      )}
      {editError && (
        <div className="mt-2 p-2 rounded text-xs bg-red-50 text-red-800 border border-red-200">{editError}</div>
      )}
      {newRowError && (
        <div className="mt-2 p-2 rounded text-xs bg-red-50 text-red-800 border border-red-200">{newRowError}</div>
      )}

      {/* ── Team list check (read-only) ─────────────────────────────────────── */}
      {showTeamListCheck && selectedClub && (
        <TeamListCheck
          // Unpaid roster rows (pre-allocated "needs size") aren't orders, so they're left out.
          orders={requests.filter(r => r.status !== "needs_size")}
          clubName={selectedClub.name}
          season={season}
          defaultAgeGroup={selectedClub.widget_config?.current_window_age_group ?? null}
          onClose={() => setShowTeamListCheck(false)}
        />
      )}

      {/* ── Merge modal ─────────────────────────────────────────────────────── */}
      {mergingRequest && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center pt-16 px-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-lg">
            <div className="flex items-center justify-between px-5 py-4 border-b">
              <div className="flex items-center gap-2 font-semibold text-gray-900">
                <GitMerge size={16} className="text-purple-600" />
                Link unmatched order to a player
              </div>
              <button type="button" onClick={() => { setMergingRequest(null); setMergeTarget(null); }} className="text-gray-400 hover:text-gray-700"><X size={16} /></button>
            </div>

            {/* Unmatched entry summary */}
            <div className="px-5 py-3 bg-purple-50 border-b text-sm">
              <p className="text-xs font-semibold text-purple-700 uppercase tracking-wide mb-1">Unmatched order</p>
              <p className="font-medium text-gray-900">{mergingRequest.first_name} {mergingRequest.last_name}{mergingRequest.year_of_birth ? ` (${mergingRequest.year_of_birth})` : ""}</p>
              <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-1 text-xs text-gray-600">
                {mergingRequest.size && <span>Size: <strong>{mergingRequest.size}</strong></span>}
                {(mergingRequest.pref_1 ?? mergingRequest.pref_2 ?? mergingRequest.pref_3) && (
                  <span>Prefs: <strong>{[mergingRequest.pref_1, mergingRequest.pref_2, mergingRequest.pref_3].filter(Boolean).map(n => `#${n}`).join(", ")}</strong></span>
                )}
                {mergingRequest.any_number && <span>Any number ✓</span>}
                {mergingRequest.order_number && <span>Order: <strong>{mergingRequest.order_number}</strong></span>}
                {mergingRequest.paid_at && <span>Paid: <strong>{new Date(mergingRequest.paid_at).toLocaleDateString()}</strong></span>}
              </div>
            </div>

            <div className="px-5 py-4">
              {!mergeTarget ? (
                <>
                  <p className="text-sm text-gray-700 mb-3">Select the player this order belongs to:</p>
                  {requests.filter(r => r.status === "needs_size").length === 0 ? (
                    <p className="text-sm text-gray-500 italic">No players awaiting size for this club.</p>
                  ) : (
                    <div className="space-y-2 max-h-64 overflow-y-auto">
                      {requests.filter(r => r.status === "needs_size").map(r => (
                        <div key={r.id} className="flex items-center justify-between border rounded-lg px-3 py-2 hover:bg-gray-50">
                          <div>
                            <span className="font-medium text-gray-900 text-sm">{r.first_name} {r.last_name}</span>
                            {r.year_of_birth && <span className="text-xs text-gray-500 ml-2">({r.year_of_birth})</span>}
                            <div className="text-xs text-gray-500 mt-0.5">
                              {[r.age_group, r.gender].filter(Boolean).join(" · ")}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setMergeTarget(r)}
                            className="text-xs px-3 py-1.5 bg-purple-600 text-white rounded hover:bg-purple-700 font-medium"
                          >
                            Link to this player
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p className="text-sm font-medium text-gray-900 mb-3">Confirm merge:</p>
                  <div className="rounded-lg bg-gray-50 border px-4 py-3 text-sm space-y-1">
                    <p><span className="text-gray-500">Player record updated:</span> <strong>{mergeTarget.first_name} {mergeTarget.last_name}</strong></p>
                    {mergingRequest.size && <p><span className="text-gray-500">Size set to:</span> <strong>{mergingRequest.size}</strong></p>}
                    {(mergingRequest.pref_1 ?? mergingRequest.pref_2 ?? mergingRequest.pref_3) && (
                      <p><span className="text-gray-500">Preferences:</span> <strong>{[mergingRequest.pref_1, mergingRequest.pref_2, mergingRequest.pref_3].filter(Boolean).map(n => `#${n}`).join(", ")}</strong></p>
                    )}
                    {mergingRequest.order_number && <p><span className="text-gray-500">Order number:</span> <strong>{mergingRequest.order_number}</strong></p>}
                    <p className="text-gray-500 pt-1 text-xs">The unmatched entry for <strong>{mergingRequest.first_name} {mergingRequest.last_name}</strong> will be deleted.</p>
                  </div>
                  {mergeError && <p className="mt-2 text-xs text-red-700">{mergeError}</p>}
                  <div className="flex gap-2 mt-4">
                    <button type="button" onClick={mergeIntoPlayer} disabled={mergeBusy} className="px-4 py-2 bg-purple-600 text-white text-sm rounded font-medium hover:bg-purple-700 disabled:opacity-50">
                      {mergeBusy ? "Merging…" : "Confirm merge"}
                    </button>
                    <button type="button" onClick={() => setMergeTarget(null)} disabled={mergeBusy} className="px-4 py-2 border text-sm rounded hover:bg-gray-50 disabled:opacity-50">
                      Back
                    </button>
                    <button type="button" onClick={() => { setMergingRequest(null); setMergeTarget(null); }} disabled={mergeBusy} className="px-4 py-2 border text-sm rounded hover:bg-gray-50 disabled:opacity-50 text-gray-500">
                      Cancel
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default PreOrderManager;
