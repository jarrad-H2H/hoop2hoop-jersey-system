// FILE: src/components/JerseyWidget.tsx
import React, { useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "../services/supabase";
import {
  smartCheckNumber,
  suggestNumbersForClubRanked,
  reserveNumberForPurchase,
  releaseReservation,
  lookupPlayerByName,
  isAgeGroupCrossPool,
  ageGroupBucketSiblings,
  clubSeasonYear,
  type PlayerCandidate,
} from "../services/allocation";

// Size labels compared the way widget.js does: case and spacing ignored, a doubled read ("MM") counts once.
function sizeKey(s: string): string {
  const t = (s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const half = t.length % 2 === 0 ? t.slice(0, t.length / 2) : "";
  return half && half + half === t ? half : t;
}

// Pre-allocated clubs keep one list per product ("mens" = the boys' list, "womens" = the girls' list). These are the
// words parents see when the name they typed is on the other page's list ("That name is on the boys' list").
function preallocListLabel(productType: string | null | undefined): string {
  return productType === "mens" ? "boys'" : productType === "womens" ? "girls'" : "";
}

interface MappingRow {
  shopify_product_id: string;
  club_id: string;
  product_type: string | null;
  widget_mode: string | null;
}

/** Maps the demo-mode "gender" prop to the DB's product_type values. */
function genderToProductType(g: string): string {
  if (g === "mens") return "mens";
  if (g === "womens") return "womens";
  return "default";
}

interface NumberSuggestion {
  jersey_number: number;
  total_stock: number;
  score?: number;
}

interface TeamRow {
  id: string;
  name: string; // BC division code, e.g. "14BC5" (what the clash checks match on)
  team_name?: string | null; // e.g. "Boston": one division can hold two of a club's teams
  club_id: string | null;
  club_id_uuid: string | null;
  age_group: string | null;
  gender: string | null;
}

type AgeGroupLabel = "U10" | "U12" | "U14" | "U16" | "U18" | "U20" | "Open" | "SLG";

function isUuidLike(v: string): boolean {
  const s = (v || "").trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

// Above U20, Super League Girls (no age cap) is the only real division for girls, so a known
// female buyer still maps to SLG -- but a male (or gender not yet known) buyer over U20 has no
// such division on file. Those are senior/open players; "Open" tracks them without falsely
// labelling them as Super League Girls (see Wolves open men's team, 2026-10-24).
function deriveAgeGroupFromYob(
  seasonYear: number,
  yob: number,
  gender?: "Male" | "Female" | null
): AgeGroupLabel {
  const age = seasonYear - yob;
  if (age <= 9) return "U10";
  if (age <= 11) return "U12";
  if (age <= 13) return "U14";
  if (age <= 15) return "U16";
  if (age <= 17) return "U18";
  if (age <= 19) return "U20";
  return gender === "Female" ? "SLG" : "Open";
}

function normalizeAgeGroup(raw: unknown): AgeGroupLabel | null {
  const s = String(raw ?? "").trim().toUpperCase();
  if (!s || s === "N/A") return null;
  if (s.includes("SLG")) return "SLG";
  const m = s.match(/U?\s*(10|12|14|16|18|20)\b/);
  if (!m) return null;
  const n = Number(m[1]);
  if (n === 10) return "U10";
  if (n === 12) return "U12";
  if (n === 14) return "U14";
  if (n === 16) return "U16";
  if (n === 18) return "U18";
  if (n === 20) return "U20";
  return null;
}

function mapNumToAgeGroup(n: number): AgeGroupLabel | null {
  if (n === 10) return "U10";
  if (n === 12) return "U12";
  if (n === 14) return "U14";
  if (n === 16) return "U16";
  if (n === 18) return "U18";
  if (n === 20) return "U20";
  return null;
}

function inferTeamAgeGroupFromName(name: string): AgeGroupLabel | null {
  const s = String(name ?? "").trim().toUpperCase();
  if (!s) return null;
  if (s.startsWith("SLG") || s.includes(" SLG") || s.includes("SLG.")) return "SLG";
  const mU = s.match(/\bU\s*(10|12|14|16|18|20)\b/);
  if (mU) return mapNumToAgeGroup(Number(mU[1]));
  const mDot = s.match(/(?:^|[^0-9])(10|12|14|16|18|20)(?=[A-Z])/);
  if (mDot) return mapNumToAgeGroup(Number(mDot[1]));
  const mTok = s.match(/\b(10|12|14|16|18|20)\b/);
  if (mTok) return mapNumToAgeGroup(Number(mTok[1]));
  return null;
}

const AGE_GROUP_LADDER: AgeGroupLabel[] = ["U10", "U12", "U14", "U16", "U18", "U20", "SLG"];

/**
 * Smoothly scrolls a section into view when it appears as a result of the customer
 * answering a previous question -- never on the widget's initial mount, even if a
 * section (e.g. the gender prompt, for unisex-product clubs) happens to already be
 * visible from the very first render. Without this guard, that first-render-visible
 * section was treated as "newly revealed" and the page auto-scrolled straight past
 * the size/name fields on load, before the customer had touched anything.
 */
function useScrollIntoViewOnReveal<T extends HTMLElement>(ref: React.RefObject<T>, active: boolean) {
  const wasActive = useRef(active);
  const isFirstRun = useRef(true);
  useEffect(() => {
    if (isFirstRun.current) {
      isFirstRun.current = false;
      wasActive.current = active;
      return;
    }
    if (active && !wasActive.current) {
      // Defer one frame so the newly-rendered content has a real layout/height
      // before we ask the browser to scroll to it.
      requestAnimationFrame(() => {
        ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
    wasActive.current = active;
  }, [active, ref]);
}

function nextAgeGroup(ag: AgeGroupLabel | null, gender?: "Male" | "Female" | null): AgeGroupLabel | null {
  if (!ag) return null;
  // U20 is the top of the numbered ladder; a girl playing up from U20 moves into Super
  // League Girls (no age cap), a boy (or gender not yet known) moves into Open. Neither
  // "Open" nor "SLG" has anywhere further to play up into.
  if (ag === "U20") return gender === "Female" ? "SLG" : "Open";
  if (ag === "Open" || ag === "SLG") return null;
  const idx = AGE_GROUP_LADDER.indexOf(ag);
  if (idx === -1 || idx >= AGE_GROUP_LADDER.length - 1) return null;
  return AGE_GROUP_LADDER[idx + 1];
}

const YesNoButtons: React.FC<{
  value: boolean | null;
  onChange: (v: boolean) => void;
  yesLabel?: string;
  noLabel?: string;
}> = ({ value, onChange, yesLabel = "Yes", noLabel = "No" }) => (
  <div className="flex gap-2">
    {([true, false] as const).map((v) => (
      <button
        key={String(v)}
        type="button"
        onClick={() => onChange(v)}
        className={[
          "px-5 py-2 rounded border text-sm font-semibold transition-colors",
          value === v
            ? "bg-indigo-600 border-indigo-700 text-white"
            : "bg-white border-gray-300 text-gray-800 hover:bg-gray-50",
        ].join(" ")}
      >
        {v ? yesLabel : noLabel}
      </button>
    ))}
  </div>
);

interface WidgetAgeGroupBracket {
  label: string;
  max_age?: number | null;
}

interface WidgetConfig {
  order_mode?: string;
  collect_surname?: boolean;
  require_yob?: boolean; // pre-allocated: year of birth mandatory in the lookup (Logan Thunder)
  collect_prefs?: boolean;
  allow_reclaim?: boolean;
  collect_gender?: boolean;
  age_group_mode?: "auto_yob" | "customer_select" | "window_set" | null;
  age_groups?: WidgetAgeGroupBracket[];
  current_window_age_group?: string | null;
  clash_detection_mode?: "yob_window" | null;
}

interface JerseyWidgetProps {
  /** Demo mode: bypass postMessage/product-ID detection and use these directly */
  clubId?: string;
  size?: string | null;
  demoMode?: boolean;
  /** Gender segment for this Shopify product: 'mens' | 'womens' | 'unisex' (default) */
  gender?: "mens" | "womens" | "unisex";
}

const JerseyWidget: React.FC<JerseyWidgetProps> = ({ clubId: propClubId, size: propSize, demoMode, gender = "unisex" }) => {
  // Shopify context
  const [shopifyProductId, setShopifyProductId] = useState<string>("");
  const [selectedSize, setSelectedSize] = useState<string>(propSize ?? "");

  // Club detection
  const [selectedClubId, setSelectedClubId] = useState<string>(propClubId ?? "");
  const [clubDetectError, setClubDetectError] = useState<string | null>(null);

  // The year ages count from (allocation.ts clubSeasonYear): 2027 for Summer 2026/27, so a
  // 2013-born is U16. Calendar year until the club's season year has loaded.
  const [seasonYear, setSeasonYear] = useState<number>(() => new Date().getFullYear());
  useEffect(() => {
    if (!selectedClubId) return;
    let cancelled = false;
    void clubSeasonYear(selectedClubId).then((y) => {
      if (!cancelled) setSeasonYear(y);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedClubId]);

  // Product type (mens/womens/default) — resolved from shopify_product_club_map in
  // production, or from the demoMode `gender` prop. Drives which inventory pool is
  // checked and which product the reservation is created against (dual-product clubs).
  const [selectedProductType, setSelectedProductType] = useState<string>(
    demoMode ? genderToProductType(gender) : "default"
  );

  const [preorderMode, setPreorderMode] = useState<"off" | "open" | "closed" | "locked">("off");
  const [allocationTypeState, setAllocationTypeState] = useState<"fcfs" | "pre_allocated">("fcfs");
  const [widgetConfig, setWidgetConfig] = useState<WidgetConfig | null>(null);
  const [widgetMode, setWidgetMode] = useState<"standard" | "retain_only">("standard");
  // Product worn only by one age group's teams (shopify_product_club_map.only_age_group, e.g.
  // Wolves' SLG jersey = "SLG"): only those teams are listed. Null for every other product.
  const [productOnlyAgeGroup, setProductOnlyAgeGroup] = useState<string | null>(null);

  // Player gender — needed to find Gold Coast's girls-only Junior/Open Girls teams,
  // which the standard YOB-derived age ladder (U10/U12/.../U18) can never match on its
  // own. For mens/womens-labeled products this is known automatically from the Shopify
  // product the customer is buying — no need to ask. For any other product_type (the
  // single-product/unisex case, INCLUDING clubs with multiple unisex stock pools from
  // different suppliers, e.g. Warriors' old-supplier vs new-supplier products -- those
  // are still both unisex, just separate stock pools) there's no gender signal from the
  // product alone, so the widget asks directly. Checking "not mens/womens" rather than
  // "=== 'default'" means this stays correct no matter what label a unisex pool uses.
  const [playerGenderAnswer, setPlayerGenderAnswer] = useState<"Male" | "Female" | null>(null);
  const isGenderedProductType = selectedProductType === "mens" || selectedProductType === "womens";
  const effectivePlayerGender: "Male" | "Female" | null =
    selectedProductType === "mens" ? "Male"
    : selectedProductType === "womens" ? "Female"
    : playerGenderAnswer;
  const needsGenderPrompt = !isGenderedProductType && playerGenderAnswer === null;

  // ── Player identity (new) ──────────────────────────────────────────────────
  const [firstName, setFirstName] = useState<string>("");
  const [lastName, setLastName] = useState<string>("");
  const [isNewPlayer, setIsNewPlayer] = useState<boolean | null>(null);
  const [lookingUpPlayer, setLookingUpPlayer] = useState(false);
  const [existingPlayerJersey, setExistingPlayerJersey] = useState<number | null>(null);
  const [existingPlayerInventoryId, setExistingPlayerInventoryId] = useState<string | null>(null);
  const [keepExistingJersey, setKeepExistingJersey] = useState<boolean | null>(null);
  const [playingUp, setPlayingUp] = useState<boolean | null>(null);
  const [matchedPlayerId, setMatchedPlayerId] = useState<string | null>(null);
  const [matchedPlayerDisplayName, setMatchedPlayerDisplayName] = useState<string | null>(null);
  const [matchedPlayerDivisionCode, setMatchedPlayerDivisionCode] = useState<string | null>(null);
  const [matchedPlayerTeamName, setMatchedPlayerTeamName] = useState<string | null>(null);
  const [identityConfirmed, setIdentityConfirmed] = useState<boolean | null>(null);
  const [playerCandidates, setPlayerCandidates] = useState<PlayerCandidate[]>([]);
  const [showSingleMatchWarning, setShowSingleMatchWarning] = useState(false);
  const [disclaimerChecked, setDisclaimerChecked] = useState(false);
  // ──────────────────────────────────────────────────────────────────────────

  // Core inputs
  const [yearOfBirth, setYearOfBirth] = useState<string>("");
  const [teamChoice, setTeamChoice] = useState<string>("not_sure");
  const [preferredNumber, setPreferredNumber] = useState<string>("");

  // Teams
  const [allTeams, setAllTeams] = useState<TeamRow[]>([]);
  const [loadingTeams, setLoadingTeams] = useState(false);

  // Cross-pool check: true when the player's age group has cross-pool jersey uniqueness
  const [crossPoolCheck, setCrossPoolCheck] = useState<boolean>(false);

  // Suggestions
  const [suggestions, setSuggestions] = useState<NumberSuggestion[]>([]);
  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);

  // UI state
  const [loadingSuggest, setLoadingSuggest] = useState(false);
  const [reserving, setReserving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reservation status
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [tick, setTick] = useState<number>(Date.now());
  const [pendingAllocationId, setPendingAllocationId] = useState<string>("");

  // The live hold (stock or made-to-order) and the size it was made in. A number is held in ONE
  // size: if the shop page's size changes before Add to Cart, widget.js drops the reservation and
  // sends "h2h:confirmedSizeChanged", and the hold is released here (Wolves, Nov 2026: George Bartle
  // reserved 5XS #10, switched to 4XS and bought a 4XS "#10" that didn't exist).
  const heldRef = useRef<{ kind: "stock" | "retain"; pendingId: string; size: string; number: number } | null>(null);
  const selectedSizeRef = useRef<string>(selectedSize);
  selectedSizeRef.current = selectedSize;
  const [sizeChangeNotice, setSizeChangeNotice] = useState<string | null>(null);
  const onConfirmationDroppedRef = useRef<((kind: string, newSize: string) => void) | null>(null);
  // Pre-allocated: the record id and size last confirmed, so a size change re-saves the same record.
  const paConfirmedRef = useRef<{ id: string; size: string; jerseyNumber: string | number; jerseyName: string } | null>(null);

  // Pre-allocated form state (only used when preorderMode === "open" && allocationTypeState === "pre_allocated")
  interface PreAllocCandidate {
    id: string;
    firstName: string;
    lastName: string;
    assignedNumber: number | null; // null = number TBC, club will confirm
    assignedNumberDisplay: string | null;
    defaultJerseyName: string;
    alreadyConfirmed: boolean;
  }
  const [paFirstName, setPaFirstName] = useState<string>("");
  const [paLastName, setPaLastName] = useState<string>("");
  const [paYob, setPaYob] = useState<string>("");
  const [paSeasonParam, setPaSeasonParam] = useState<string>("");
  const [paLookupDone, setPaLookupDone] = useState<boolean>(false);
  const [paLooking, setPaLooking] = useState<boolean>(false);
  const [paCandidates, setPaCandidates] = useState<PreAllocCandidate[]>([]);
  // Set when nothing was found on this page's list but the same name is on the club's other list ("mens" | "womens").
  const [paOtherList, setPaOtherList] = useState<"mens" | "womens" | null>(null);
  const [paSelected, setPaSelected] = useState<PreAllocCandidate | null>(null);
  const [paJerseyName, setPaJerseyName] = useState<string>("");
  const [paSize, setPaSize] = useState<string>("");
  const [paSubmitting, setPaSubmitting] = useState<boolean>(false);
  const [paFallback, setPaFallback] = useState<boolean>(false);
  const [paSubmitted, setPaSubmitted] = useState<boolean>(false);
  const [paError, setPaError] = useState<string | null>(null);

  // Pre-order preference form state (only used when preorderMode === "open" && allocationTypeState === "fcfs")
  const [pref1, setPref1] = useState<string>("");
  const [pref2, setPref2] = useState<string>("");
  const [pref3, setPref3] = useState<string>("");
  const [anyNumber, setAnyNumber] = useState<boolean>(false);
  const [claimedCurrentChecked, setClaimedCurrentChecked] = useState<boolean>(false);
  const [claimedCurrentNum, setClaimedCurrentNum] = useState<string>("");
  const [preorderSubmitted, setPreorderSubmitted] = useState<boolean>(false);
  // FCFS widget_config-driven state
  const [fcfsJerseyName, setFcfsJerseyName] = useState<string>("");
  const [customerSelectedAgeGroup, setCustomerSelectedAgeGroup] = useState<string>("");
  const [yobOverflowConfirmed, setYobOverflowConfirmed] = useState<boolean | null>(null);
  const [fcfsDisclaimerChecked, setFcfsDisclaimerChecked] = useState<boolean>(false);
  const [fcfsMadeToOrderChecked, setFcfsMadeToOrderChecked] = useState<boolean>(false);

  // Retain-only mode state (Celtics "retain my number" product)
  const [retainLooking, setRetainLooking] = useState(false);
  const [retainLookupDone, setRetainLookupDone] = useState(false);
  const [retainFoundNumber, setRetainFoundNumber] = useState<number | null>(null);
  const [retainPlayerId, setRetainPlayerId] = useState<string | null>(null);
  const [retainLookupError, setRetainLookupError] = useState<string | null>(null);
  const [retainConfirming, setRetainConfirming] = useState(false);
  const [retainPendingId, setRetainPendingId] = useState<string>("");
  const [retainMadeToOrderChecked, setRetainMadeToOrderChecked] = useState(false);

  const yobNum = useMemo(() => Number(yearOfBirth), [yearOfBirth]);
  const yobValid = Number.isFinite(yobNum) && yobNum >= 1900 && yobNum <= 2100;

  const derivedAgeGroup: AgeGroupLabel | null = useMemo(() => {
    if (!yobValid) return null;
    return deriveAgeGroupFromYob(seasonYear, yobNum, effectivePlayerGender);
  }, [seasonYear, yobNum, yobValid, effectivePlayerGender]);

  // When player is playing up, search against the age group ABOVE their YOB-derived group
  const effectiveAgeGroup: AgeGroupLabel | null = useMemo(() => {
    if (keepExistingJersey === true && playingUp === true) {
      return nextAgeGroup(derivedAgeGroup, effectivePlayerGender);
    }
    return derivedAgeGroup;
  }, [derivedAgeGroup, keepExistingJersey, playingUp, effectivePlayerGender]);

  const remainingSeconds = expiresAt
    ? Math.max(0, Math.floor((expiresAt - tick) / 1000))
    : 0;

  // ── widget_config derived values ──────────────────────────────────────────
  const wc = widgetConfig;
  const paRequireYob = wc?.require_yob === true;

  const resolvedFcfsAgeGroup: string | null = useMemo(() => {
    const mode = wc?.age_group_mode;
    if (!mode) return derivedAgeGroup; // fallback to Seahawks-style YOB derivation
    if (mode === "window_set") return wc?.current_window_age_group ?? null;
    if (mode === "customer_select") return customerSelectedAgeGroup || null;
    if (mode === "auto_yob") {
      if (!yobValid) return null;
      const age = seasonYear - yobNum;
      const groups = wc?.age_groups ?? [];
      for (const g of groups) {
        if (g.max_age == null || age <= g.max_age) return g.label;
      }
      return groups.length > 0 ? groups[groups.length - 1].label : derivedAgeGroup;
    }
    return derivedAgeGroup;
  }, [wc, customerSelectedAgeGroup, yobValid, yobNum, seasonYear, derivedAgeGroup]);

  // Label of the oldest age group if current YOB overflows all brackets (auto_yob only)
  const fcfsYobOverflowGroupLabel: string | null = useMemo(() => {
    if (wc?.age_group_mode !== "auto_yob" || !yobValid) return null;
    const groups = wc?.age_groups ?? [];
    if (!groups.length) return null;
    const last = groups[groups.length - 1];
    if (last.max_age == null) return null; // no upper bound on last group = catch-all
    return seasonYear - yobNum > last.max_age ? last.label : null;
  }, [wc, yobValid, yobNum, seasonYear]);
  // ─────────────────────────────────────────────────────────────────────────

  const sizeSelected = Boolean((selectedSize || "").trim());
  const teamSelected = Boolean((teamChoice || "").trim());
  const namesFilled = firstName.trim().length > 0 && lastName.trim().length > 0;

  // Whether the customer needs to pick which player they are (multiple same-name matches)
  const needsCandidateSelection =
    isNewPlayer === false && playerCandidates.length > 1 && matchedPlayerId === null && !lookingUpPlayer;

  // Whether identity confirmation is needed (player found but not yet confirmed)
  const needsIdentityConfirm =
    isNewPlayer === false && matchedPlayerDisplayName !== null && identityConfirmed === null && !lookingUpPlayer &&
    playerCandidates.length === 0 && !showSingleMatchWarning;

  // Whether the "keeping jersey" prompt needs to be answered (only after identity confirmed)
  const needsKeepPrompt =
    isNewPlayer === false && identityConfirmed === true && existingPlayerJersey !== null;

  // Whether the "playing up?" prompt needs to be answered
  // Only shown when: returning player, confirmed identity, keeping their jersey,
  // AND there is a valid age group above their YOB-derived one
  const needsPlayingUpPrompt =
    isNewPlayer === false &&
    identityConfirmed === true &&
    existingPlayerJersey !== null &&
    keepExistingJersey === true &&
    playingUp === null &&
    nextAgeGroup(derivedAgeGroup) !== null;

  const canSuggest =
    Boolean(selectedClubId) &&
    sizeSelected &&
    namesFilled &&
    yobValid &&
    !needsGenderPrompt &&
    isNewPlayer !== null &&
    (matchedPlayerDisplayName === null || identityConfirmed !== null) &&
    (!needsKeepPrompt || keepExistingJersey !== null) &&
    !needsPlayingUpPrompt &&
    teamSelected &&
    !loadingSuggest &&
    !reserving &&
    !lookingUpPlayer;

  const canConfirm =
    canSuggest &&
    selectedNumber !== null &&
    disclaimerChecked &&
    !reserving &&
    !loadingSuggest;

  const notifyShopify = (
    type: "h2h:reservation:ready" | "h2h:reservation:cleared" | "h2h:preallocated:ready" | "h2h:preorder:unmatched",
    payload?: any
  ) => {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type, ...(payload || {}) }, "*");
      }
      window.dispatchEvent(new CustomEvent(type, { detail: payload || {} }));
    } catch (_) {}
  };

  // Reports the widget's real content height to the parent Shopify page whenever it
  // changes, so the theme can resize the iframe to fit instead of showing its own
  // internal scrollbar -- customers were missing newly-revealed questions because they
  // had to discover and scroll a separate scroll area inside a fixed-height iframe.
  // Requires a small addition on the Shopify theme side to consume "h2h:resize" and
  // actually set the iframe's height (see buy-buttons.liquid).
  const widgetRootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = widgetRootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const postHeight = () => {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage(
            { type: "h2h:resize", height: el.scrollHeight },
            "*"
          );
        }
      } catch (_) {}
    };
    const observer = new ResizeObserver(postHeight);
    observer.observe(el);
    postHeight();
    return () => observer.disconnect();
  }, []);

  // Tell widget.js the moment a valid club is confirmed so it can reveal the iframe.
  // This is the authoritative reveal signal — widget.js never reveals based on height alone.
  useEffect(() => {
    if (!selectedClubId) return;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "h2h:clubConfirmed" }, "*");
      }
    } catch (_) {}
  }, [selectedClubId]);

  // Demo mode: sync club + size from props when they change
  useEffect(() => {
    if (!demoMode) return;
    if (propClubId) {
      setSelectedClubId(propClubId);
      setClubDetectError(null);
    }
  }, [demoMode, propClubId]);

  useEffect(() => {
    if (!demoMode) return;
    setSelectedSize(propSize ?? "");
    setSuggestions([]);
    setSelectedNumber(null);
    setError(null);
  }, [demoMode, propSize]);

  // Read query params (production: ?productId=... in iframe URL, or ?clubId=... for standalone pre-allocated form)
  useEffect(() => {
    if (demoMode) return; // skip in demo mode — club comes from props
    try {
      const params = new URLSearchParams(window.location.search);
      const pid = (params.get("productId") || params.get("product_id") || "").trim();
      if (pid) setShopifyProductId(pid);

      // Standalone pre-allocated access: ?clubId=<uuid> bypasses Shopify product lookup
      const directSeasonParam = (params.get("season") || "").trim();
      if (directSeasonParam) setPaSeasonParam(directSeasonParam);

      const directClubId = (params.get("clubId") || params.get("club_id") || "").trim();
      if (directClubId && !pid) {
        void (async () => {
          const { data } = await supabase
            .from("clubs")
            .select("id, preorder_mode, allocation_type, is_client, widget_config")
            .eq("id", directClubId)
            .limit(1);
          const club = (data?.[0] as { id: string; preorder_mode: string; allocation_type: string; is_client: boolean; widget_config: WidgetConfig | null } | undefined);
          if (!club?.is_client) return;
          setSelectedClubId(club.id);
          setPreorderMode((club.preorder_mode as "off" | "open" | "closed" | "locked") ?? "off");
          setAllocationTypeState((club.allocation_type as "fcfs" | "pre_allocated") ?? "fcfs");
          setWidgetConfig(club.widget_config ?? null);
        })();
      }
    } catch (_) {}
    setTeamChoice("not_sure");
  }, [demoMode]);

  // Listen for Shopify variant changes (production iframe only)
  useEffect(() => {
    if (demoMode) return; // skip in demo mode — size comes from props
    const onMsg = (event: MessageEvent) => {
      try {
        const data: any = event?.data;
        if (data && data.type === "h2h:confirmedSizeChanged") {
          onConfirmationDroppedRef.current?.(String(data.kind || ""), String(data.size || ""));
          return;
        }
        if (!data || data.type !== "h2h:variantChanged") return;
        const rawSize = (data.size || "").trim();
        // A swatch label read with its hover-tooltip copy arrives doubled ("MM", "3XS3XS");
        // no real size label is two copies of itself, so keep one (Wolves, Oct 2026).
        const half = rawSize.length % 2 === 0 ? rawSize.slice(0, rawSize.length / 2) : "";
        const size = half && half + half === rawSize ? half : rawSize;
        if (size) {
          setSelectedSize(size);
          setSuggestions([]);
          setSelectedNumber(null);
          setError(null);
        }
        const pid = (data.productId || data.product_id || "").toString().trim();
        if (pid) setShopifyProductId(pid);
      } catch (_) {}
    };
    window.addEventListener("message", onMsg);

    // Tell the parent page's widget.js we're ready to receive variant state now.
    // Without this, a customer who taps a size before this listener attaches (the
    // iframe's own load event firing is not the same moment as this effect running)
    // has that selection silently dropped -- widget.js has no way of knowing nobody
    // was listening yet, and never retries on its own. Asking explicitly the moment
    // we're actually ready closes that race regardless of which side is slower.
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "h2h:requestState" }, "*");
      }
    } catch (_) {}

    return () => window.removeEventListener("message", onMsg);
  }, [demoMode]);

  // Detect club via mapping table (production: productId → club lookup)
  useEffect(() => {
    if (demoMode) return; // skip in demo mode — club set directly from propClubId
    const run = async () => {
      setClubDetectError(null);
      setSelectedClubId("");
      setPreorderMode("off");
      setProductOnlyAgeGroup(null);
      const pid = (shopifyProductId || "").trim();
      if (!pid) return;
      const { data, error } = await supabase
        .from("shopify_product_club_map")
        .select("shopify_product_id, club_id, product_type, bundle_jersey_property, widget_mode, only_age_group, clubs(preorder_mode, allocation_type, is_client, widget_config)")
        .eq("shopify_product_id", pid)
        .limit(1);
      if (error) { setClubDetectError(error.message); return; }
      const row = (data?.[0] as (MappingRow & { clubs?: { preorder_mode?: string; is_client?: boolean } | { preorder_mode?: string; is_client?: boolean }[] | null }) | undefined) ?? undefined;
      if (!row?.club_id) {
        setClubDetectError("Club could not be detected for this product.");
        return;
      }
      const clubJoin = Array.isArray(row.clubs) ? row.clubs[0] : row.clubs;
      if (!clubJoin?.is_client) {
        // Club exists but is not active — stay hidden, no error shown to customer
        return;
      }
      setSelectedClubId(row.club_id);
      setSelectedProductType(row.product_type ?? "default");
      setPreorderMode((clubJoin?.preorder_mode as "off" | "open" | "closed" | "locked") ?? "off");
      setAllocationTypeState(((clubJoin as any)?.allocation_type as "fcfs" | "pre_allocated") ?? "fcfs");
      const resolvedWc = ((clubJoin as any)?.widget_config as WidgetConfig | null) ?? null;
      setWidgetConfig(resolvedWc);
      setWidgetMode((row as any).widget_mode === "retain_only" ? "retain_only" : "standard");
      setProductOnlyAgeGroup(((row as any).only_age_group as string | null)?.trim() || null);
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: "h2h:config",
            bundleJerseyProperty: (row as any).bundle_jersey_property ?? null,
            currentWindowAgeGroup: resolvedWc?.current_window_age_group ?? null,
            preorderMode: (clubJoin?.preorder_mode as string | undefined) ?? null,
            // A pre-order club whose window isn't open (stock clubs are always "off" too).
            preorderNotOpen:
              (clubJoin?.preorder_mode ?? "off") === "off" &&
              (resolvedWc?.order_mode === "fcfs" || resolvedWc?.order_mode === "pre_allocated"),
          }, "*");
        }
      } catch (_) {}
    };
    void run();
  }, [demoMode, shopifyProductId]);

  // Countdown tick
  useEffect(() => {
    if (!expiresAt) return;
    const t = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [expiresAt]);

  // Auto-clear when expired
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => {
      if (Date.now() >= expiresAt) {
        setExpiresAt(null);
        setStatusMessage("");
        setSelectedNumber(null);
        setPendingAllocationId("");
        if (heldRef.current?.kind === "stock") heldRef.current = null;
        notifyShopify("h2h:reservation:cleared");
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  // Auto-populate FCFS jersey name from last name when collect_surname is on
  useEffect(() => {
    if (wc?.collect_surname) {
      setFcfsJerseyName(lastName.trim().toUpperCase());
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastName]);

  // Load teams for club
  useEffect(() => {
    const load = async () => {
      setAllTeams([]);
      if (!selectedClubId) return;
      setLoadingTeams(true);
      try {
        const useUuid = isUuidLike(selectedClubId);
        const q = supabase
          .from("teams")
          .select("id, name, team_name, club_id, club_id_uuid, age_group, gender")
          .order("name")
          .order("team_name");
        const { data, error } = useUuid
          ? await q.eq("club_id_uuid", selectedClubId)
          : await q.eq("club_id", selectedClubId);
        if (error) throw error;
        const rows = (data ?? []) as TeamRow[];
        const filtered = rows.filter((t) =>
          useUuid
            ? String(t.club_id_uuid || "") === selectedClubId
            : String(t.club_id || "") === selectedClubId
        );
        setAllTeams(filtered);
      } catch (e: any) {
        setAllTeams([]);
      } finally {
        setLoadingTeams(false);
      }
    };
    void load();
  }, [selectedClubId]);

  // Cross-pool flag: recompute when club or effective age group changes
  // Uses effectiveAgeGroup so playing-up searches check cross-pool for the target group
  useEffect(() => {
    if (!selectedClubId || !effectiveAgeGroup) {
      setCrossPoolCheck(false);
      return;
    }
    void isAgeGroupCrossPool(selectedClubId, effectiveAgeGroup).then(setCrossPoolCheck);
  }, [selectedClubId, effectiveAgeGroup]);

  // Reset all lookup + question state whenever identity inputs change.
  // Lookup itself is triggered by the "Find Available Numbers" button, not auto-fired.
  useEffect(() => {
    setExistingPlayerJersey(null);
    setExistingPlayerInventoryId(null);
    setKeepExistingJersey(null);
    setPlayingUp(null);
    setMatchedPlayerId(null);
    setMatchedPlayerDisplayName(null);
    setMatchedPlayerDivisionCode(null);
    setMatchedPlayerTeamName(null);
    setIdentityConfirmed(null);
    setPlayerCandidates([]);
    setShowSingleMatchWarning(false);
    setSuggestions([]);
    setSelectedNumber(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNewPlayer, selectedClubId, firstName, lastName, yobNum]);

  const clearMessages = () => {
    setError(null);
    setStatusMessage("");
    setSizeChangeNotice(null);
  };

  // Filter by effectiveAgeGroup, not derivedAgeGroup -- when playing up, the team being
  // selected for THIS purchase is in the higher age group, not the player's own raw-YOB band.
  //
  // Gold Coast's girls-only Junior (=U14+U16 merged) and Open Girls (=U18+Open merged)
  // divisions can never match the standard ladder tag (normalizeAgeGroup/
  // inferTeamAgeGroupFromName can't parse "Junior"/"Open Girls" at all), so those teams
  // would otherwise never appear here for ANY buyer. Widen the match to also include
  // raw-label merge-bucket siblings of effectiveAgeGroup, gated on the player's gender
  // being known and Female (these divisions are girls-only). Also narrow by team gender
  // so a Male buyer never sees Female-only teams and vice versa (Mixed/unset always shown).
  //
  // Super League Girls (Seahawks) has no age limit — it is the only girls' competition above
  // U14 and younger girls play up into it (BC exports: SLG girls also in U12G/U14G) — so a
  // girl always sees her club's SLG teams, whatever her year of birth.
  //
  // The age group above is listed too: players can play up one group, and between seasons the
  // next season's group is one up until a new BC report moves the season year on.
  const filteredTeams = useMemo(() => {
    if (!effectiveAgeGroup) return [];
    // A product worn only by one age group's teams (Wolves' SLG jersey): list only those teams.
    if (productOnlyAgeGroup) {
      const only = productOnlyAgeGroup.toUpperCase();
      return (allTeams ?? []).filter((t) => {
        const tag = normalizeAgeGroup(t.age_group) ?? inferTeamAgeGroupFromName(t.name);
        return (tag ?? "").toUpperCase() === only;
      });
    }
    const groups = [effectiveAgeGroup, nextAgeGroup(effectiveAgeGroup, effectivePlayerGender)].filter((g): g is AgeGroupLabel => !!g);
    const bucketSiblingsLower = groups.flatMap((g) => ageGroupBucketSiblings(g)).map((s) => s.toLowerCase());
    return (allTeams ?? []).filter((t) => {
      const fromAgeGroupCol = normalizeAgeGroup(t.age_group);
      const fromName = inferTeamAgeGroupFromName(t.name);
      const tag = fromAgeGroupCol ?? fromName;
      const standardMatch = !!tag && groups.includes(tag);
      const bucketMatch =
        effectivePlayerGender === "Female" &&
        !!t.age_group &&
        bucketSiblingsLower.includes(t.age_group.trim().toLowerCase());
      const slgMatch = effectivePlayerGender === "Female" && tag === "SLG";
      if (!standardMatch && !bucketMatch && !slgMatch) return false;

      if (!effectivePlayerGender) return true;
      const teamGender = (t.gender || "").trim();
      if (!teamGender || teamGender === "Mixed") return true;
      return effectivePlayerGender === "Female" ? teamGender === "Female" : teamGender === "Male";
    });
  }, [allTeams, effectiveAgeGroup, effectivePlayerGender, productOnlyAgeGroup]);

  useEffect(() => {
    if (!effectiveAgeGroup || teamChoice === "not_sure") return;
    const exists = filteredTeams.some((t) => t.id === teamChoice);
    if (!exists) setTeamChoice("not_sure");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveAgeGroup, filteredTeams]);

  const orderedTeamOptions = useMemo(() => {
    const notSure: TeamRow[] = [{
      id: "not_sure",
      name: "I don't know / Not assigned yet",
      club_id: null,
      club_id_uuid: null,
      age_group: derivedAgeGroup ?? null,
      gender: null,
    }];
    if (!derivedAgeGroup || !filteredTeams.length) return notSure;
    return [...notSure, ...filteredTeams];
  }, [filteredTeams, derivedAgeGroup]);

  // Clear stale suggestions whenever the inputs that determine the number pool change.
  // This ensures the grid is always in sync with what the user has entered.
  useEffect(() => {
    setSuggestions([]);
    setSelectedNumber(null);
    setError(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedClubId, selectedSize, yobNum]);

  // ── Retain-only mode handlers ─────────────────────────────────────────────

  const handleRetainLookup = async () => {
    setError(null);
    setRetainLookupDone(false);
    setRetainFoundNumber(null);
    setRetainPlayerId(null);
    setRetainLookupError(null);
    if (!sizeSelected) { setError("Please select a size above to continue."); return; }
    if (!firstName.trim() || !lastName.trim()) { setError("Please enter your first name and surname."); return; }
    if (!yobValid) { setError("Please enter a valid year of birth."); return; }
    setRetainLooking(true);
    try {
      const ageGroup = yobNum ? deriveAgeGroupFromYob(seasonYear, yobNum, effectivePlayerGender) : null;
      const result = await lookupPlayerByName({
        clubId: selectedClubId,
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        yearOfBirth: yobNum,
        ageGroup,
        productType: selectedProductType,
      });
      if (result.found && result.currentJerseyNumber != null) {
        setRetainFoundNumber(result.currentJerseyNumber);
        setRetainPlayerId(result.playerId ?? null);
      } else if (result.found) {
        setRetainLookupError("no_number");
      } else {
        setRetainLookupError("not_found");
      }
    } catch {
      setError("Lookup failed. Please try again.");
    } finally {
      setRetainLooking(false);
      setRetainLookupDone(true);
    }
  };

  const handleRetainConfirm = async () => {
    if (retainFoundNumber === null) return;
    if (!retainMadeToOrderChecked) { setError("Please acknowledge the made-to-order policy before confirming."); return; }
    setRetainConfirming(true);
    setError(null);
    setSizeChangeNotice(null);
    const reservedSize = selectedSize;
    try {
      const result = await reserveNumberForPurchase({
        clubId: selectedClubId,
        jerseyNumber: retainFoundNumber,
        size: reservedSize,
        seasonYear: seasonYear,
        yearOfBirth: yobNum,
        playerFirstName: firstName.trim(),
        playerLastName: lastName.trim(),
        isNewPlayer: false,
        keepExistingJersey: true,
        previousInventoryId: null,
        productType: selectedProductType,
        madeToOrder: true,
        playerId: retainPlayerId,
      });
      if (!result.success) { setError(result.message || "Could not reserve. Please try again."); return; }
      const pid = result.pendingAllocationId || "";
      heldRef.current = { kind: "retain", pendingId: pid, size: reservedSize, number: retainFoundNumber };
      if (sizeKey(selectedSizeRef.current) !== sizeKey(reservedSize)) {
        handleConfirmationDropped("reservation", selectedSizeRef.current);
        return;
      }
      setRetainPendingId(pid);
      notifyShopify("h2h:reservation:ready", {
        jerseyNumber: retainFoundNumber,
        pendingAllocationId: pid,
        playerName: `${firstName.trim()} ${lastName.trim()}`.trim(),
        size: reservedSize,
      });
    } catch (e: any) {
      setError(e?.message || "Reservation failed.");
    } finally {
      setRetainConfirming(false);
    }
  };

  // ─────────────────────────────────────────────────────────────────────────

  // Triggered by "Find Available Numbers" button.
  // For returning players who haven't been looked up yet, runs lookup first;
  // if that surfaces prompts (identity confirm, keep jersey, playing up) we
  // return early and let the UI questions appear before the next click.
  const handleFindNumbers = async () => {
    clearMessages();
    if (!selectedClubId) { setError(clubDetectError || "Club could not be detected for this product."); return; }
    if (!namesFilled) { setError("Please enter first name and surname."); return; }
    if (!yobValid) { setError("Please enter a valid year of birth."); return; }
    if (isNewPlayer === null) { setError("Please answer whether you're new to this club."); return; }

    // If returning player and lookup not yet done, run it now
    if (isNewPlayer === false && matchedPlayerId === null && !lookingUpPlayer) {
      setLookingUpPlayer(true);
      try {
        const ageGroup = yobNum ? deriveAgeGroupFromYob(seasonYear, yobNum, effectivePlayerGender) : null;
        const result = await lookupPlayerByName({
          clubId: selectedClubId,
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          yearOfBirth: yobNum,
          ageGroup,
          productType: selectedProductType,
        });
        if (result.found) {
          if (result.candidates && result.candidates.length > 1) {
            // Multiple players with the same name — show picker before identity confirm
            setPlayerCandidates(result.candidates);
            return;
          }
          setMatchedPlayerId(result.playerId ?? null);
          const displayName = [result.matchedFirstName, result.matchedLastName]
            .filter(Boolean).join(" ");
          setMatchedPlayerDisplayName(displayName || null);
          if (result.currentJerseyNumber != null) {
            setExistingPlayerJersey(result.currentJerseyNumber);
            setExistingPlayerInventoryId(result.previousInventoryId ?? null);
          }
          // Plan B: store team identifiers for team-aware clash checking after identity confirmed
          setMatchedPlayerDivisionCode(result.divisionCode ?? null);
          setMatchedPlayerTeamName(result.teamName ?? null);
          // Stop here — let the identity confirm / keep jersey prompts appear
          return;
        }
      } catch (_) {
        // Non-fatal — fall through to suggest
      } finally {
        setLookingUpPlayer(false);
      }
    }

    // If prompts are still pending, stop — user must answer them first
    if (needsCandidateSelection) return;
    if (showSingleMatchWarning) return;
    if (needsIdentityConfirm) return;
    if (needsKeepPrompt && keepExistingJersey === null) {
      setError("Please answer whether you're keeping your current jersey number."); return;
    }
    if (needsPlayingUpPrompt) return;

    await handleSuggest();
  };

  const handleSuggest = async () => {
    clearMessages();
    if (!selectedClubId) { setError(clubDetectError || "Club could not be detected for this product."); return; }
    if (!sizeSelected) { setError("Please select a size above to continue."); return; }
    if (!namesFilled) { setError("Please enter first name and surname."); return; }
    if (!yobValid) { setError("Please enter a valid year of birth."); return; }
    if (needsGenderPrompt) { setError("Please confirm the player's gender before continuing."); return; }
    if (isNewPlayer === null) { setError("Please answer whether you're new to this club."); return; }
    if (needsKeepPrompt && keepExistingJersey === null) {
      setError("Please answer whether you're keeping your current jersey number."); return;
    }
    if (!teamSelected) { setError("Please select a team (or choose Not sure/Not assigned yet)."); return; }

    // The buyer's actual YOB is always safe to pass through: when a real team is
    // selected, clash-checking is purely team-vs-team and ignores YOB entirely; when
    // no team is known (e.g. "playing up" but "not sure" which higher team), this
    // correctly falls back to the standard ±1-year YOB window for the buyer's real
    // age, rather than leaving YOB undefined (which previously fell through to an
    // incorrect "treat as 18+/Open" default).
    const yobForSearch = yobNum;

    // Plan B: returning player with confirmed identity and a known team.
    // Passing divisionCode + teamName switches the allocation functions from the
    // conservative YOB-window path to team-aware logic: only same-team numbers
    // are hard-blocked; different-team numbers (even within ±1 YOB) are allowed.
    const planBDivisionCode =
      isNewPlayer === false &&
      identityConfirmed === true &&
      matchedPlayerId !== null &&
      matchedPlayerDivisionCode !== null
        ? matchedPlayerDivisionCode
        : undefined;
    const planBTeamName =
      planBDivisionCode !== undefined ? matchedPlayerTeamName ?? undefined : undefined;

    // New (or unconfirmed) players who picked an actual team from the dropdown still
    // need same-team clash protection — teamChoice was previously only used to tag the
    // reservation record (teamId) and never passed into clash checking, so a new player
    // could be shown a number already worn by a teammate. Resolve the chosen team's
    // name here and fall back to it whenever Plan B's team identity isn't available.
    const selectedTeamName =
      teamChoice !== "not_sure"
        ? allTeams.find((t) => t.id === teamChoice)?.name ?? undefined
        : undefined;
    // Playing up: Plan B's matched team is the player's PRIMARY (lower) team, which does
    // NOT apply to this purchase — they're buying a second jersey for a DIFFERENT, higher
    // team selected from the dropdown. Prioritise that dropdown selection in this case.
    // Plan B keeps the looked-up team as-is. Swapping in the dropdown pick (old behaviour) broke
    // the teammate match for Seahawks records, whose team is in division_code with team_name
    // null — a confirmed player who also picked their own team lost all same-team blocking.
    // The pick is still applied, additively, as pickedTeamCode below.
    const effectiveDivisionCode = playingUp === true ? undefined : planBDivisionCode;
    const effectiveTeamName =
      playingUp === true
        ? selectedTeamName
        : planBDivisionCode !== undefined
          ? planBTeamName
          : selectedTeamName;

    // yob_window mode: strip all team context so clash checking uses the pure
    // YOB ±1 window rather than team-aware same-team blocking.
    const yobWindowMode = wc?.clash_detection_mode === "yob_window";

    // Layer 1 (ALLOCATION_LOGIC.md 2b/2c): the birth-year window ALWAYS applies, unless the buyer is
    // a returning player confirmed by name lookup (Plan B). A team the buyer merely picked from the
    // dropdown can only ADD protection (same-team block), it never replaces the birth-year check.
    const planBActive = effectiveDivisionCode !== undefined;
    const enforceYobWindow = !planBActive;
    // A team picked from the dropdown only ever ADDS protection, in Plan B as well.
    const pickedTeamCode = !yobWindowMode ? selectedTeamName : undefined;

    setLoadingSuggest(true);
    setSuggestions([]);
    setSelectedNumber(null);

    try {
      const ranked = await suggestNumbersForClubRanked({
        clubId: selectedClubId,
        size: selectedSize,
        seasonYear: seasonYear,
        yearOfBirth: yobForSearch,
        ageGroup: yobWindowMode ? undefined : (effectiveAgeGroup ?? undefined),
        divisionCode: yobWindowMode ? undefined : effectiveDivisionCode,
        teamName: yobWindowMode ? undefined : effectiveTeamName,
        crossPoolCheck,
        productType: selectedProductType,
        excludePlayerId: matchedPlayerId,
        enforceYobWindow,
        selectedTeamCode: pickedTeamCode,
        buyerGender: effectivePlayerGender,
        productAgeGroup: productOnlyAgeGroup,
        limit: 30,
      });

      const pref = Number(preferredNumber);
      if (Number.isFinite(pref)) {
        try {
          const check = await smartCheckNumber(selectedClubId, pref, {
            seasonYear: seasonYear,
            yearOfBirth: yobForSearch,
            ageGroup: yobWindowMode ? undefined : (effectiveAgeGroup ?? undefined),
            divisionCode: yobWindowMode ? undefined : effectiveDivisionCode,
            teamName: yobWindowMode ? undefined : effectiveTeamName,
            crossPoolCheck,
            productType: selectedProductType,
            excludePlayerId: matchedPlayerId,
            enforceYobWindow,
            selectedTeamCode: pickedTeamCode,
            buyerGender: effectivePlayerGender,
            productAgeGroup: productOnlyAgeGroup,
          });
          const hasStockForSize = (check.stockBySize ?? []).some(
            (s) => String(s.size).toLowerCase() === String(selectedSize).toLowerCase() && s.count > 0
          );
          const noClash = (check.clashes ?? []).length === 0;
          if (hasStockForSize && noClash) {
            const exists = ranked.some((r) => r.jersey_number === pref);
            const boosted: NumberSuggestion[] = exists
              ? ranked
              : [{ jersey_number: pref, total_stock: 1, score: -999 }, ...ranked];
            setSuggestions(boosted);
          } else {
            setSuggestions(ranked);
          }
        } catch (_) {
          setSuggestions(ranked);
        }
      } else {
        setSuggestions(ranked);
      }

      if (!ranked || ranked.length === 0) {
        // Layer 3 (last resort, ALLOCATION_LOGIC.md): only reached when Layer 1 (birth-year window,
        // plus any stated team) and Layer 2 (Plan B) left NO number in this size. It goes by team
        // alone (the birth-year window is dropped), using the team found by name lookup and/or the
        // team the buyer picked from the dropdown, so teammates' numbers are still excluded.
        if (!planBActive && yobValid && !yobWindowMode) {
          try {
            let fallbackDivisionCode: string | null = null;
            let fallbackTeamName: string | null = null;
            let fallbackPlayerId: string | null = null;
            try {
              const lookup = await lookupPlayerByName({
                clubId: selectedClubId,
                firstName: firstName.trim(),
                lastName: lastName.trim(),
                yearOfBirth: yobNum,
              });
              if (lookup.found) {
                // When multiple records share the same name, pick the first with a team assignment.
                fallbackDivisionCode = lookup.divisionCode
                  ?? lookup.candidates?.find(c => c.divisionCode)?.divisionCode
                  ?? null;
                fallbackTeamName = lookup.teamName
                  ?? lookup.candidates?.find(c => c.divisionCode)?.teamName
                  ?? null;
                fallbackPlayerId = lookup.playerId
                  ?? lookup.candidates?.find(c => c.divisionCode)?.playerId
                  ?? null;
              }
            } catch (_) {
              // lookup failed — rely on the picked team below (if any)
            }
            const haveLookupTeam = Boolean(fallbackDivisionCode && fallbackTeamName);
            if (haveLookupTeam || selectedTeamName) {
              const fallbackRanked = await suggestNumbersForClubRanked({
                clubId: selectedClubId,
                size: selectedSize,
                seasonYear: seasonYear,
                yearOfBirth: yobForSearch,
                ageGroup: effectiveAgeGroup ?? undefined,
                divisionCode: haveLookupTeam ? fallbackDivisionCode : undefined,
                teamName: haveLookupTeam ? fallbackTeamName : selectedTeamName,
                selectedTeamCode: selectedTeamName,
                buyerGender: effectivePlayerGender,
                productAgeGroup: productOnlyAgeGroup,
                crossPoolCheck,
                productType: selectedProductType,
                excludePlayerId: matchedPlayerId ?? fallbackPlayerId ?? undefined,
                limit: 30,
              });
              if (fallbackRanked.length > 0) {
                setSuggestions(fallbackRanked);
                return;
              }
            }
          } catch (_) {
            // fallback failed silently — fall through to error below
          }
        }
        setError("No available numbers found for this size. Please discuss with your club to arrange a loan singlet until new stock arrives.");
      }
    } catch (e: any) {
      setError(e?.message || "Failed to suggest numbers.");
    } finally {
      setLoadingSuggest(false);
    }
  };
  const handlePickSuggestion = (num: number) => {
    setSelectedNumber(num);
    setPreferredNumber(String(num));
    setError(null);
  };

  const handleReserve = async () => {
    clearMessages();
    if (!selectedClubId) { setError(clubDetectError || "Club could not be detected for this product."); return; }
    if (!sizeSelected) { setError("Please select a size above to continue."); return; }
    if (!namesFilled) { setError("Please enter first name and surname."); return; }
    if (!yobValid) { setError("Please enter a valid year of birth."); return; }
    if (isNewPlayer === null) { setError("Please answer whether you're new to this club."); return; }
    if (needsKeepPrompt && keepExistingJersey === null) {
      setError("Please answer whether you're keeping your current jersey number."); return;
    }
    if (!teamSelected) { setError("Please select a team (or choose Not sure/Not assigned yet)."); return; }
    if (selectedNumber === null) { setError("Please choose a suggested number before confirming."); return; }
    if (!disclaimerChecked) { setError("Please accept the disclaimer before reserving."); return; }

    setReserving(true);
    const reservedSize = selectedSize;
    try {
      const result = await reserveNumberForPurchase({
        clubId: selectedClubId,
        jerseyNumber: selectedNumber,
        size: reservedSize,
        seasonYear: seasonYear,
        yearOfBirth: yobNum,
        teamId: teamChoice === "not_sure" ? null : teamChoice,
        expiresMinutes: 30,
        // Player identity
        playerFirstName: firstName.trim(),
        playerLastName: lastName.trim(),
        isNewPlayer: isNewPlayer,
        keepExistingJersey: keepExistingJersey,
        previousJerseyNumber: existingPlayerJersey ?? null,
        previousInventoryId: existingPlayerInventoryId ?? null,
        productType: selectedProductType,
        playerId: isNewPlayer === false && identityConfirmed === true ? matchedPlayerId : null,
      });

      if (!result.success) {
        setError(result.message || "Could not reserve that number.");
        return;
      }

      const expiry = Date.now() + 30 * 60 * 1000;
      setExpiresAt(expiry);

      const pid = result.pendingAllocationId || "";
      heldRef.current = { kind: "stock", pendingId: pid, size: reservedSize, number: selectedNumber };
      if (sizeKey(selectedSizeRef.current) !== sizeKey(reservedSize)) {
        // The size changed while the number was being reserved: let it go straight away.
        handleConfirmationDropped("reservation", selectedSizeRef.current);
        return;
      }
      setPendingAllocationId(pid);
      setStatusMessage(`Jersey #${selectedNumber} reserved.`);

      // widget.js checks this size against the page's and drops the reservation if it changed meanwhile.
      notifyShopify("h2h:reservation:ready", {
        jerseyNumber: selectedNumber,
        pendingAllocationId: pid,
        playerName: `${firstName.trim()} ${lastName.trim()}`.trim(),
        size: reservedSize,
      });
    } catch (e: any) {
      setError(e?.message || "Reservation failed.");
    } finally {
      setReserving(false);
    }
  };

  // ── Pre-allocated mode handlers ──────────────────────────────────────────────

  const handlePreAllocLookup = async () => {
    setPaError(null);
    if (!paFirstName.trim() || !paLastName.trim()) { setPaError("Please enter the player's first name and surname."); return; }
    // Year of birth is only mandatory for clubs with widget_config.require_yob (Logan Thunder);
    // other pre-allocated clubs keep it optional.
    const yobRaw = paYob.trim();
    const yob = yobRaw ? Number(yobRaw) : null;
    if (paRequireYob && !yobRaw) { setPaError("Please enter the player's year of birth."); return; }
    if (yob !== null && (!Number.isFinite(yob) || yob < 1900 || yob > 2100)) { setPaError(paRequireYob ? "Year of birth doesn't look right — please enter a 4-digit year, e.g. 2008." : "Year of birth doesn't look right — leave it blank if you're not sure."); return; }
    setPaLooking(true);
    setPaLookupDone(false);
    setPaCandidates([]);
    setPaOtherList(null);
    setPaSelected(null);
    try {
      const res = await fetch("/api/preorder/lookup-preallocated", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clubId: selectedClubId, season: paSeasonParam || null, productType: selectedProductType || null, shopifyProductId: shopifyProductId || undefined, firstName: paFirstName.trim(), lastName: paLastName.trim(), yearOfBirth: yob }),
      });
      const json = await res.json();
      if (!json.ok) { setPaError(json.error ?? "Lookup failed."); return; }
      setPaCandidates(json.candidates ?? []);
      setPaOtherList(json.otherProductType === "mens" || json.otherProductType === "womens" ? json.otherProductType : null);
    } catch {
      setPaError("Could not reach the server. Please try again.");
    } finally {
      setPaLooking(false);
      setPaLookupDone(true);
    }
  };

  const handlePreAllocSelectCandidate = (candidate: PreAllocCandidate) => {
    setPaSelected(candidate);
    setPaJerseyName(candidate.defaultJerseyName);
    setPaError(null);
  };

  const JERSEY_NAME_RE = /^[A-Za-z' \-]+$/;

  const handlePreAllocFallbackSubmit = async () => {
    setPaError(null);
    const size = selectedSize || paSize.trim();
    if (!size) { setPaError("Please enter your jersey size."); return; }
    if (!paFirstName.trim() || !paLastName.trim()) { setPaError("Please enter the player's first name and surname."); return; }
    setPaSubmitting(true);
    try {
      const yob = paYob.trim() ? Number(paYob.trim()) : undefined;
      const res = await fetch("/api/preorder/submit-unmatched", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clubId: selectedClubId,
          season: paSeasonParam || undefined,
          productType: selectedProductType || undefined,
          firstName: paFirstName.trim(),
          lastName: paLastName.trim(),
          yearOfBirth: yob,
          size,
        }),
      });
      const json = await res.json();
      if (!json.ok) { setPaError(json.error ?? "Could not save your details. Please try again."); return; }
      setPaSubmitted(true);
      notifyShopify("h2h:preorder:unmatched", {
        preorderRequestId: json.preorderRequestId,
        lastName: paLastName.trim(),
      });
    } catch {
      setPaError("Could not reach the server. Please try again.");
    } finally {
      setPaSubmitting(false);
    }
  };

  const handlePreAllocConfirm = async () => {
    setPaError(null);
    if (!paSelected) return;
    if (!paJerseyName.trim()) { setPaError("Jersey name cannot be blank."); return; }
    if (!JERSEY_NAME_RE.test(paJerseyName.trim())) { setPaError("Jersey name may only contain letters, spaces, hyphens, and apostrophes."); return; }
    if (paJerseyName.trim().length > 25) { setPaError("Jersey name must be 25 characters or fewer."); return; }
    const size = selectedSize || paSize.trim();
    if (!size) { setPaError("Please enter your jersey size."); return; }
    setPaSubmitting(true);
    try {
      const res = await fetch("/api/preorder/confirm-size", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preorderRequestId: paSelected.id, jerseyName: paJerseyName.trim().toUpperCase(), size, shopifyProductId: shopifyProductId || undefined, yearOfBirth: paYob.trim() ? Number(paYob.trim()) : undefined }),
      });
      const json = await res.json();
      if (!json.ok) { setPaError(json.error ?? "Could not save your details. Please try again."); return; }
      setPaSubmitted(true);
      paConfirmedRef.current = {
        id: json.preorderRequestId ?? paSelected.id,
        size,
        jerseyNumber: paSelected.assignedNumberDisplay ?? paSelected.assignedNumber ?? "",
        jerseyName: paJerseyName.trim().toUpperCase(),
      };
      notifyShopify("h2h:preallocated:ready", {
        jerseyNumber: paConfirmedRef.current.jerseyNumber,
        jerseyName: paConfirmedRef.current.jerseyName,
        preorderRequestId: paConfirmedRef.current.id,
        size,
      });
    } catch {
      setPaError("Could not reach the server. Please try again.");
    } finally {
      setPaSubmitting(false);
    }
  };

  // widget.js saw the page's size change before Add to Cart.
  // Stock / made-to-order: it dropped the reservation; release the hold now (not in 30 minutes)
  // and ask for the number again in the new size. Pre-allocated: re-save the record in the new size.
  const handleConfirmationDropped = (kind: string, newSize: string) => {
    if (kind === "preallocated") {
      void reconfirmPreallocSize(newSize);
      return;
    }
    const held = heldRef.current;
    if (!held) return;
    heldRef.current = null;
    void releaseReservation(held.pendingId);
    const toSize = newSize || selectedSizeRef.current;
    const changed = `You changed the size${toSize ? ` to ${toSize}` : ""}, and a number is held in one size only.`;
    if (held.kind === "stock") {
      setExpiresAt(null);
      setStatusMessage("");
      setPendingAllocationId("");
      setSelectedNumber(null);
      setSuggestions([]);
      setSizeChangeNotice(`${changed} #${held.number} in size ${held.size} has been released. Click "Find Available Numbers" to choose your number in the new size.`);
    } else {
      setRetainPendingId("");
      setSizeChangeNotice(`${changed} Please click "Confirm & Reserve #${held.number}" again to reserve it in the new size.`);
    }
    notifyShopify("h2h:reservation:cleared");
  };
  onConfirmationDroppedRef.current = handleConfirmationDropped;

  const reconfirmPreallocSize = async (newSize: string) => {
    const sent = paConfirmedRef.current;
    const size = newSize || selectedSizeRef.current;
    if (!sent || !size || sizeKey(size) === sizeKey(sent.size)) return;
    setPaSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/preorder/confirm-size", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preorderRequestId: sent.id, jerseyName: sent.jerseyName, size, shopifyProductId: shopifyProductId || undefined, yearOfBirth: paYob.trim() ? Number(paYob.trim()) : undefined }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error ?? "save failed");
      const newId = json.preorderRequestId ?? sent.id;
      paConfirmedRef.current = { ...sent, id: newId, size };
      // The cart details only carry the record id, so they need re-sending only if that changed.
      if (newId !== sent.id) {
        notifyShopify("h2h:preallocated:ready", {
          jerseyNumber: sent.jerseyNumber,
          jerseyName: sent.jerseyName,
          preorderRequestId: newId,
          size,
          resend: true,
        });
      }
    } catch {
      setError(`You changed the size to ${size}, but we couldn't save the change. Please reload this page and confirm your details again before adding to cart.`);
    } finally {
      setPaSubmitting(false);
    }
  };

  // ─────────────────────────────────────────────────────────────────────────────

  const handlePreorderSubmit = () => {
    setError(null);
    if (!selectedClubId) { setError(clubDetectError || "Club could not be detected for this product."); return; }
    if (!sizeSelected) { setError("Please select a size above to continue."); return; }
    if (!namesFilled) { setError("Please enter first name and surname."); return; }
    if (!yobValid) { setError("Please enter a valid year of birth."); return; }
    if (fcfsYobOverflowGroupLabel && yobOverflowConfirmed === null) { setError("Please confirm your year of birth before continuing."); return; }
    if (!fcfsMadeToOrderChecked) { setError("Please acknowledge the made-to-order policy before submitting."); return; }
    if (!fcfsDisclaimerChecked) { setError("Please confirm your details are correct before submitting."); return; }

    const collectPrefs = wc?.collect_prefs !== false;
    const allowReclaim = wc?.allow_reclaim ?? true;
    const collectGender = wc?.collect_gender ?? true;
    const collectSurname = wc?.collect_surname === true;

    if (collectSurname) {
      const jn = fcfsJerseyName.trim();
      if (!jn) { setError("Please enter your surname for jersey printing."); return; }
      if (!/^[A-Za-z' \-]+$/.test(jn)) { setError("Surname to be printed may only contain letters, spaces, hyphens, and apostrophes."); return; }
      if (jn.length > 25) { setError("Surname to be printed must be 25 characters or fewer."); return; }
    }
    if (wc?.age_group_mode === "customer_select" && !customerSelectedAgeGroup) {
      setError("Please select your age group."); return;
    }
    if (collectGender && !playerGenderAnswer) { setError("Please select a gender."); return; }

    const parsePref = (s: string): number | null => {
      if (!s.trim()) return null;
      const n = Number(s.trim());
      return Number.isFinite(n) && Number.isInteger(n) && n >= 0 && n <= 99 && n !== 69 ? n : null;
    };
    const p1 = collectPrefs ? parsePref(pref1) : null;
    const p2 = collectPrefs ? parsePref(pref2) : null;
    const p3 = collectPrefs ? parsePref(pref3) : null;
    const claimedCurrent = (collectPrefs && allowReclaim && claimedCurrentChecked) ? parsePref(claimedCurrentNum) : null;

    if (collectPrefs) {
      if (!anyNumber && p1 === null && p2 === null && p3 === null && !claimedCurrentChecked) {
        setError("Please enter at least one number preference, or check 'Any number is fine'.");
        return;
      }
      if ([pref1, pref2, pref3].some(s => s.trim() && parsePref(s) === null)) {
        setError("Preferences must be valid jersey numbers (0–99, not 69).");
        return;
      }
      if (allowReclaim && claimedCurrentChecked && !claimedCurrentNum.trim()) {
        setError("Please enter your current jersey number, or uncheck the keep-my-number option.");
        return;
      }
      if (allowReclaim && claimedCurrentChecked && claimedCurrent === null) {
        setError("Current jersey number must be valid (0–99, not 69).");
        return;
      }
    }

    const payload = {
      type: "h2h:preorder:ready",
      pref1: p1, pref2: p2, pref3: p3,
      anyNumber: collectPrefs ? anyNumber : true,
      claimedCurrent,
      firstName: firstName.trim(), lastName: lastName.trim(),
      jerseyName: collectSurname ? fcfsJerseyName.trim() || null : null,
      yob: yobNum, ageGroup: resolvedFcfsAgeGroup,
      clubId: selectedClubId, size: selectedSize,
      gender: playerGenderAnswer,
    };
    sendPreorderDetails(payload);
    setPreorderSubmitted(true);
  };

  const submittedPreorderRef = useRef<{ size: string } & Record<string, unknown> | null>(null);
  const sendPreorderDetails = (payload: { size: string } & Record<string, unknown>) => {
    submittedPreorderRef.current = payload;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(payload, "*");
      }
      window.dispatchEvent(new CustomEvent("h2h:preorder:ready", { detail: payload }));
    } catch (_) {}
  };

  // The customer picked another size after submitting: they'll pay for the new size, so the
  // pre-order details must follow it (Gladstone test, Oct 2026: cart line L, recorded size M).
  useEffect(() => {
    const sent = submittedPreorderRef.current;
    if (!preorderSubmitted || !sent || !selectedSize || sent.size === selectedSize) return;
    // `resend`: widget.js ignores it once the item is already in the cart (that line keeps its size).
    sendPreorderDetails({ ...sent, size: selectedSize, resend: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSize, preorderSubmitted]);

  // ── Auto-scroll: nudge the customer to each newly-revealed section instead of
  // relying on them to notice and scroll manually (see useScrollIntoViewOnReveal). ──
  const genderPromptRef = useRef<HTMLDivElement>(null);
  const candidateSelectionRef = useRef<HTMLDivElement>(null);
  const singleMatchWarningRef = useRef<HTMLDivElement>(null);
  const identityConfirmRef = useRef<HTMLDivElement>(null);
  const keepPromptRef = useRef<HTMLDivElement>(null);
  const playingUpPromptRef = useRef<HTMLDivElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);

  useScrollIntoViewOnReveal(genderPromptRef, needsGenderPrompt);
  useScrollIntoViewOnReveal(candidateSelectionRef, needsCandidateSelection);
  useScrollIntoViewOnReveal(singleMatchWarningRef, showSingleMatchWarning);
  useScrollIntoViewOnReveal(identityConfirmRef, needsIdentityConfirm);
  useScrollIntoViewOnReveal(keepPromptRef, needsKeepPrompt && !lookingUpPlayer);
  useScrollIntoViewOnReveal(playingUpPromptRef, needsPlayingUpPrompt);
  useScrollIntoViewOnReveal(suggestionsRef, suggestions.length > 0);
  // Deliberately no auto-scroll when a number is picked: the suggestions grid, the
  // disclaimer checkbox, and the Confirm & Reserve button are already all visible
  // together on screen at that point -- scrolling here risked carrying the disclaimer
  // checkbox off-screen past the customer's eye line, right before the one step they
  // must not skip.

  // Production: render nothing until a club mapping is confirmed.
  // The iframe starts at opacity:0 in widget.js and only reveals on h2h:resize
  // with height > 80px. Returning an empty div here keeps scrollHeight = 0,
  // so non-H2H product pages stay invisible throughout (no flash, no layout shift).
  if (!demoMode && !selectedClubId) {
    return <div ref={widgetRootRef} />;
  }

  // A pre-order club (Club Manager Order Mode FCFS / pre-allocated) whose window hasn't been
  // opened in the Pre-Order Manager yet has no stock to sell from, so it must not fall back to
  // the stock form (Gladstone Senior Domestic, Oct 2026).
  const preorderNotOpenYet =
    preorderMode === "off" &&
    (widgetConfig?.order_mode === "fcfs" || widgetConfig?.order_mode === "pre_allocated");

  return (
    <div ref={widgetRootRef} className="w-full max-w-[440px]">
      <div className="mb-3">
        <h3 className="text-base font-semibold">Choose your jersey number</h3>
        <p className="text-xs text-gray-600 mt-1">
          Select your size above, then enter details below to find an available playing number.
        </p>
      </div>

      {error && (
        <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded p-3 mb-3">
          {error}
        </div>
      )}

      {sizeChangeNotice && (
        <div role="alert" className="text-sm text-amber-900 bg-amber-50 border-2 border-amber-400 rounded p-3 mb-3">
          {sizeChangeNotice}
        </div>
      )}

      {clubDetectError && !selectedClubId && (
        <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-3 mb-3">
          {clubDetectError}
          {!shopifyProductId && <div className="mt-1">(Waiting for product context from Shopify.)</div>}
        </div>
      )}

      <div className="bg-white border rounded p-4 space-y-4">

        {/* Size (read-only from Shopify variant selector) */}
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">
            Size
          </label>
          <div className="border rounded px-3 py-2 text-sm bg-gray-50">
            {sizeSelected ? selectedSize : "Select a size above to continue"}
          </div>
        </div>

        {/* Retain-only mode — "retain my number" made-to-order product */}
        {widgetMode === "retain_only" && (
          retainPendingId ? (
            <div className="mt-2 rounded-lg border-2 border-amber-400 bg-amber-50 p-4 text-center space-y-1">
              <p className="text-base font-bold text-emerald-700">✓ Jersey #{retainFoundNumber} reserved!</p>
              <p className="font-bold text-amber-900 text-sm">⚠️ Your order is NOT complete yet.</p>
              <p className="text-amber-800 text-sm">
                You must click <strong>Add to Cart</strong> and <strong>complete checkout</strong> to secure your number.
              </p>
            </div>
          ) : (
            <>
              <p className="text-xs text-gray-500">
                This product is for existing Celtics players who want to retain their current jersey number in a made-to-order jersey. Enter your details below to find your registered number.
              </p>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">First Name <span className="text-red-500">*</span></label>
                <input type="text" className="border rounded px-3 py-2 w-full text-base" placeholder="First name" value={firstName} onChange={(e) => { setFirstName(e.target.value); setRetainLookupDone(false); setRetainFoundNumber(null); setRetainLookupError(null); }} />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Surname <span className="text-red-500">*</span></label>
                <input type="text" className="border rounded px-3 py-2 w-full text-base" placeholder="Surname" value={lastName} onChange={(e) => { setLastName(e.target.value); setRetainLookupDone(false); setRetainFoundNumber(null); setRetainLookupError(null); }} />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Year of Birth <span className="text-red-500">*</span></label>
                <input type="number" className="border rounded px-3 py-2 w-full text-base" placeholder="e.g. 2008" value={yearOfBirth} onChange={(e) => { setYearOfBirth(e.target.value); setRetainLookupDone(false); setRetainFoundNumber(null); setRetainLookupError(null); }} />
              </div>

              <button
                type="button"
                onClick={() => void handleRetainLookup()}
                disabled={retainLooking}
                className="w-full px-4 py-2 rounded font-semibold text-sm bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 transition-colors"
              >
                {retainLooking ? "Looking up…" : "Find My Number"}
              </button>

              {retainLookupDone && retainFoundNumber !== null && (
                <>
                  <div className="bg-indigo-50 border border-indigo-200 rounded p-3">
                    <p className="text-sm font-semibold text-indigo-900">
                      Your registered jersey number is <span className="text-2xl font-bold">#{retainFoundNumber}</span>
                    </p>
                    <p className="text-xs text-indigo-700 mt-1">This will be the number on your new made-to-order jersey.</p>
                  </div>

                  <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={retainMadeToOrderChecked}
                      onChange={(e) => setRetainMadeToOrderChecked(e.target.checked)}
                    />
                    <span className="font-bold text-red-600">
                      I understand this is a made-to-order product and cannot be exchanged or refunded if I select the wrong size.
                    </span>
                  </label>

                  <button
                    type="button"
                    onClick={() => void handleRetainConfirm()}
                    disabled={retainConfirming || !retainMadeToOrderChecked}
                    className="w-full px-4 py-2 rounded font-semibold text-sm bg-emerald-600 text-white hover:bg-emerald-700 disabled:bg-gray-300 disabled:text-gray-600 transition-colors"
                  >
                    {retainConfirming ? "Reserving…" : `Confirm & Reserve #${retainFoundNumber}`}
                  </button>
                </>
              )}

              {retainLookupDone && retainLookupError === "not_found" && (
                <div className="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900">
                  <p className="font-semibold">We couldn't find your details in our records.</p>
                  <p className="mt-1">Please check the spelling, or make sure you're entering the <strong>player's</strong> name (not a parent's name). If you need help, contact the club directly.</p>
                  <p className="mt-2">If you don't yet have a number assigned, please order from the <strong>stock jersey product</strong> instead.</p>
                </div>
              )}

              {retainLookupDone && retainLookupError === "no_number" && (
                <div className="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900">
                  <p className="font-semibold">No playing number found for your record.</p>
                  <p className="mt-1">This product is only available to members with a playing number assigned from the most recent season. Please purchase from our <strong>Jersey Stock product</strong>.</p>
                </div>
              )}
            </>
          )
        )}

        {/* Pre-order: window closed or locked */}
        {widgetMode !== "retain_only" && (preorderMode === "closed" || preorderMode === "locked") && (
          <div className="py-6 text-center">
            <div className="text-3xl mb-2">🏀</div>
            <p className="font-semibold text-gray-900">Pre-orders are now closed</p>
            <p className="text-sm text-gray-500 mt-2">
              Jersey number preferences are being allocated. Your club will notify you of the outcome soon.
            </p>
          </div>
        )}

        {/* Pre-order club whose window hasn't been opened yet */}
        {widgetMode !== "retain_only" && preorderNotOpenYet && (
          <div className="py-6 text-center">
            <div className="text-3xl mb-2">🏀</div>
            <p className="font-semibold text-gray-900">Pre-orders aren't open yet</p>
            <p className="text-sm text-gray-500 mt-2">
              Your club hasn't opened jersey pre-orders yet. Please check back soon.
            </p>
          </div>
        )}

        {/* Pre-allocated: window open — player confirms size + jersey name */}
        {widgetMode !== "retain_only" && preorderMode === "open" && allocationTypeState === "pre_allocated" && (
          (paSubmitted && paSelected) ? (
            <div className="py-4 text-center space-y-2">
              <p className="text-base font-bold text-emerald-700">✓ Details confirmed!</p>
              <p className="text-sm text-gray-700">
                {paSelected.assignedNumber == null ? (
                  <>Jersey printed as <span className="font-bold">{paJerseyName}</span> in size <span className="font-bold">{selectedSize || paSize}</span>. Your club will confirm your jersey number before printing.</>
                ) : (
                  <>Jersey <span className="font-bold text-indigo-700">#{paSelected.assignedNumberDisplay ?? paSelected.assignedNumber}</span> printed as <span className="font-bold">{paJerseyName}</span> in size <span className="font-bold">{selectedSize || paSize}</span>.</>
                )}
              </p>
              <div className="rounded-lg border-2 border-amber-400 bg-amber-50 p-3 mt-2">
                <p className="font-bold text-amber-900 text-sm">⚠️ Your order is NOT complete yet.</p>
                <p className="text-amber-800 text-sm mt-1">Click <strong>Add to Cart</strong> and <strong>complete checkout</strong> to finalise your order.</p>
              </div>
            </div>
          ) : (paSubmitted && paFallback) ? (
            <div className="py-4 text-center space-y-2">
              <p className="text-base font-bold text-emerald-700">✓ Details saved!</p>
              <p className="text-sm text-gray-600">Your club will confirm your jersey number before jerseys are printed.</p>
              <div className="rounded-lg border-2 border-amber-400 bg-amber-50 p-3 mt-2">
                <p className="font-bold text-amber-900 text-sm">⚠️ Your order is NOT complete yet.</p>
                <p className="text-amber-800 text-sm mt-1">Click <strong>Add to Cart</strong> and <strong>complete checkout</strong> to finalise your order.</p>
              </div>
            </div>
          ) : (
            <>
              {paError && (
                <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded p-3">
                  {paError}
                </div>
              )}

              {/* Step 1: Name + DOB entry */}
              {!paSelected && (
                <>
                  <p className="text-xs text-gray-500">Your jersey number has already been allocated by the club. Enter your details below to confirm your size.</p>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Player's First Name</label>
                    <input type="text" className="border rounded px-3 py-2 w-full text-base" placeholder="First name" value={paFirstName} onChange={e => { setPaFirstName(e.target.value); setPaLookupDone(false); setPaCandidates([]); setPaOtherList(null); }} />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Player's Surname</label>
                    <input type="text" className="border rounded px-3 py-2 w-full text-base" placeholder="Last name" value={paLastName} onChange={e => { setPaLastName(e.target.value); setPaLookupDone(false); setPaCandidates([]); setPaOtherList(null); }} />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Year of Birth {paRequireYob ? <span className="text-red-500">*</span> : <span className="normal-case font-normal text-gray-400">(optional)</span>}</label>
                    <input type="number" required={paRequireYob} className="border rounded px-3 py-2 w-full text-base" placeholder="e.g. 2008" value={paYob} onChange={e => { setPaYob(e.target.value); setPaLookupDone(false); setPaCandidates([]); setPaOtherList(null); }} />
                  </div>

                  <button
                    type="button"
                    onClick={handlePreAllocLookup}
                    disabled={paLooking}
                    className="w-full px-4 py-2 rounded font-semibold text-sm bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 transition-colors"
                  >
                    {paLooking ? "Searching…" : "Find My Record"}
                  </button>

                  {/* Lookup results */}
                  {paLookupDone && paCandidates.length === 0 && (
                    <div className="space-y-3">
                      {paOtherList ? (
                        // Nothing on this page's list, but the same name is on the club's other list (wrong jersey page).
                        <div className="bg-amber-50 border border-amber-300 rounded p-3 text-sm text-amber-900 space-y-1">
                          <p className="font-semibold">That name is on the {preallocListLabel(paOtherList)} list.</p>
                          <p>
                            {preallocListLabel(selectedProductType) ? `You're on the ${preallocListLabel(selectedProductType)} jersey page, which only has ${preallocListLabel(selectedProductType)} names. ` : ""}
                            Please order from the {preallocListLabel(paOtherList)} jersey page instead.
                          </p>
                        </div>
                      ) : (
                        <div className="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900">
                          We couldn't find a match in our records. Please check the spelling, or make sure you're entering the <strong>player's</strong> name (not a parent's name).
                        </div>
                      )}
                      {!paFallback && paOtherList ? (
                        // Still possible (e.g. the club listed a girl on the boys' list): the club confirms the number.
                        <button
                          type="button"
                          onClick={() => setPaFallback(true)}
                          className="text-xs text-gray-500 underline text-left"
                        >
                          I still want to order this jersey — the club will confirm my number
                        </button>
                      ) : !paFallback ? (
                        <div className="bg-gray-50 border border-gray-200 rounded p-3 space-y-2">
                          <p className="text-sm font-semibold text-gray-800">Not on the list? No problem.</p>
                          <p className="text-sm text-gray-600">Place your order now and your club will confirm your jersey number before jerseys are printed.</p>
                          <button
                            type="button"
                            onClick={() => setPaFallback(true)}
                            className="w-full px-4 py-2 rounded font-semibold text-sm bg-gray-700 text-white hover:bg-gray-800 transition-colors"
                          >
                            Continue — club will confirm my number
                          </button>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <p className="text-xs text-gray-500">We'll pass your details to the club and they'll confirm your number before printing.</p>
                          {!selectedSize && (
                            <div>
                              <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Size</label>
                              <input
                                type="text"
                                className="border rounded px-3 py-2 w-full text-base"
                                placeholder="e.g. S, M, L, XL, 2XL"
                                value={paSize}
                                onChange={e => setPaSize(e.target.value)}
                              />
                            </div>
                          )}
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => setPaFallback(false)}
                              className="px-4 py-2 border border-gray-300 text-gray-700 rounded text-sm font-medium hover:bg-gray-50"
                            >
                              Back
                            </button>
                            <button
                              type="button"
                              onClick={handlePreAllocFallbackSubmit}
                              disabled={paSubmitting}
                              className="flex-1 px-4 py-2 bg-gray-700 text-white rounded text-sm font-semibold hover:bg-gray-800 disabled:opacity-50 transition-colors"
                            >
                              {paSubmitting ? "Saving…" : "Place Order — Club Will Confirm"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {paLookupDone && paCandidates.length > 0 && (
                    <div>
                      <p className="text-xs font-semibold text-gray-700 mb-2 uppercase tracking-wide">We found the following — is one of these the player?</p>
                      <div className="space-y-2">
                        {paCandidates.map(c => (
                          <div key={c.id} className="flex items-center justify-between bg-indigo-50 border border-indigo-200 rounded p-3">
                            <div>
                              <span className="font-semibold text-gray-900">{c.firstName} {c.lastName}</span>
                              {c.assignedNumber != null
                                ? <span className="ml-2 text-indigo-700 font-bold">#{c.assignedNumberDisplay ?? c.assignedNumber}</span>
                                : <span className="ml-2 text-xs text-gray-500">(number to be confirmed by club)</span>}
                              {c.alreadyConfirmed && <span className="ml-2 text-xs text-green-700">(size already confirmed)</span>}
                            </div>
                            <button
                              type="button"
                              onClick={() => handlePreAllocSelectCandidate(c)}
                              className="px-3 py-1.5 text-xs font-semibold bg-indigo-600 text-white rounded hover:bg-indigo-700"
                            >
                              Yes, that's me
                            </button>
                          </div>
                        ))}
                        <div className="flex flex-col gap-1 pt-1">
                          <button
                            type="button"
                            onClick={() => { setPaLookupDone(false); setPaCandidates([]); }}
                            className="text-xs text-gray-500 underline text-left"
                          >
                            Try a different spelling
                          </button>
                          <button
                            type="button"
                            onClick={() => { setPaCandidates([]); setPaFallback(true); }}
                            className="text-xs text-gray-500 underline text-left"
                          >
                            My name isn't here — proceed, club will confirm my number
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* Step 2: Confirm number + jersey name + size */}
              {paSelected && (
                <>
                  <div className="bg-indigo-50 border border-indigo-200 rounded p-3">
                    {paSelected.assignedNumber != null
                      ? <p className="text-sm font-semibold text-indigo-900">Your jersey number is <span className="text-2xl font-bold">#{paSelected.assignedNumberDisplay ?? paSelected.assignedNumber}</span></p>
                      : <p className="text-sm font-semibold text-indigo-900">Your jersey number will be confirmed by your club before jerseys are printed. Please confirm your size and the name on your jersey below.</p>}
                  </div>

                  {wc?.collect_surname && (
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">
                        Name on Jersey <span className="font-normal text-gray-400 normal-case">(last name only)</span>
                      </label>
                      <input
                        type="text"
                        className="border rounded px-3 py-2 w-full text-base uppercase"
                        value={paJerseyName}
                        onChange={e => {
                          const v = e.target.value.replace(/[^A-Za-z' \-]/g, "");
                          setPaJerseyName(v.toUpperCase());
                        }}
                        maxLength={25}
                        placeholder="SMITH"
                      />
                      <p className="text-xs text-gray-500 mt-1">Correct the spelling if needed. Letters, spaces, hyphens, and apostrophes only.</p>
                    </div>
                  )}

                  {/* Size: use Shopify variant if available, otherwise show input */}
                  {!selectedSize && (
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Size</label>
                      <input
                        type="text"
                        className="border rounded px-3 py-2 w-full text-base"
                        placeholder="e.g. S, M, L, XL, 2XL"
                        value={paSize}
                        onChange={e => setPaSize(e.target.value)}
                      />
                    </div>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => { setPaSelected(null); setPaJerseyName(""); setPaSize(""); setPaError(null); }}
                      className="px-4 py-2 border border-gray-300 text-gray-700 rounded text-sm font-medium hover:bg-gray-50"
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      onClick={handlePreAllocConfirm}
                      disabled={paSubmitting}
                      className="flex-1 px-4 py-2 bg-indigo-600 text-white rounded text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50 transition-colors"
                    >
                      {paSubmitting ? "Saving…" : "Confirm"}
                    </button>
                  </div>
                </>
              )}
            </>
          )
        )}

        {/* Pre-order FCFS: window open */}
        {widgetMode !== "retain_only" && preorderMode === "open" && allocationTypeState === "fcfs" && (
          preorderSubmitted ? (
            <div className="py-6 text-center">
              <div className="text-3xl mb-2">🛒</div>
              <p className="font-semibold text-gray-900">Almost done!</p>
              <p className="text-sm text-gray-500 mt-2">
                Your size and number preferences are ready.
              </p>
              <p className="text-sm font-semibold text-indigo-700 mt-2">
                Add to cart and complete checkout to lock in your jersey — preferences are not saved until payment is received.
              </p>
            </div>
          ) : (
            <>
              {/* First name */}
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">First Name <span className="text-red-500">*</span></label>
                <input type="text" className="border rounded px-3 py-2 w-full text-base" placeholder="First name" value={firstName} onChange={(e) => setFirstName(e.target.value)} />
              </div>

              {/* Surname */}
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Surname <span className="text-red-500">*</span></label>
                <input type="text" className="border rounded px-3 py-2 w-full text-base" placeholder="Surname" value={lastName} onChange={(e) => setLastName(e.target.value)} />
              </div>

              {/* Surname to be printed (required — only shown when collect_surname is on; handlePreorderSubmit rejects it blank) */}
              {wc?.collect_surname && (
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Surname to be printed <span className="text-red-500">*</span></label>
                  <input
                    type="text"
                    required
                    aria-required="true"
                    className="border rounded px-3 py-2 w-full text-base uppercase"
                    placeholder="SMITH"
                    value={fcfsJerseyName}
                    onChange={(e) => setFcfsJerseyName(e.target.value.replace(/[^A-Za-z' \-]/g, "").toUpperCase())}
                    maxLength={25}
                  />
                  <p className="text-xs font-semibold text-red-600 mt-1">Surnames only: first names and nicknames can't be requested.</p>
                  <p className="text-xs text-gray-500 mt-1">Will be printed on the back of your jersey. Edit if needed. Letters, spaces, hyphens, and apostrophes only.</p>
                </div>
              )}

              {/* Year of Birth */}
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Year of Birth <span className="text-red-500">*</span></label>
                <input
                  type="number"
                  required
                  className="border rounded px-3 py-2 w-full text-base"
                  placeholder="e.g. 2013"
                  value={yearOfBirth}
                  onChange={(e) => { setYearOfBirth(e.target.value); setYobOverflowConfirmed(null); }}
                />
              </div>

              {/* YOB overflow prompt (auto_yob mode — age exceeds all configured brackets) */}
              {fcfsYobOverflowGroupLabel && yobOverflowConfirmed === null && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-3">
                  <p className="text-sm text-amber-900">
                    Is your year of birth <strong>{yearOfBirth}</strong> correct? This would place you above our oldest age group (<strong>{fcfsYobOverflowGroupLabel}</strong>). Would you like to continue?
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setYobOverflowConfirmed(true)}
                      className="px-4 py-2 rounded border text-sm font-semibold bg-amber-700 border-amber-800 text-white hover:bg-amber-800"
                    >Yes, continue</button>
                    <button
                      type="button"
                      onClick={() => { setYearOfBirth(""); setYobOverflowConfirmed(null); }}
                      className="px-4 py-2 rounded border text-sm font-semibold bg-white border-gray-300 text-gray-800 hover:bg-gray-50"
                    >No, re-enter</button>
                  </div>
                </div>
              )}

              {/* Customer selects age group (customer_select mode) */}
              {wc?.age_group_mode === "customer_select" && (
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Age Group</label>
                  <select
                    className="border rounded px-3 py-2 w-full text-sm"
                    value={customerSelectedAgeGroup}
                    onChange={(e) => setCustomerSelectedAgeGroup(e.target.value)}
                  >
                    <option value="">Select your age group</option>
                    {(wc.age_groups ?? []).map((g) => (
                      <option key={g.label} value={g.label}>{g.label}</option>
                    ))}
                  </select>
                </div>
              )}

              {/* Gender (conditional — collect_gender defaults to true for backwards compat) */}
              {(wc?.collect_gender ?? true) && (
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Gender <span className="text-red-500">*</span></label>
                  <div className="flex gap-4">
                    {(["Male", "Female"] as const).map((g) => (
                      <label key={g} className="flex items-center gap-1.5 text-sm cursor-pointer">
                        <input type="radio" name="preorder-gender" checked={playerGenderAnswer === g} onChange={() => setPlayerGenderAnswer(g)} />
                        {g}
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {/* Number preferences (conditional — collect_prefs defaults to true) */}
              {(wc?.collect_prefs !== false) && (
                <div className="border-t pt-3">
                  <div className="text-xs font-semibold text-gray-700 uppercase tracking-wide mb-1">Jersey Number Preferences</div>
                  <p className="text-xs text-gray-500 mb-3">Enter up to three choices in order. Numbers are allocated first-come-first-served by payment time — earlier payers get higher priority.</p>
                  {[
                    { label: "1st choice", val: pref1, set: setPref1 },
                    { label: "2nd choice", val: pref2, set: setPref2 },
                    { label: "3rd choice", val: pref3, set: setPref3 },
                  ].map(({ label, val, set }) => (
                    <div key={label} className="flex items-center gap-2 mb-2">
                      <label className="text-xs text-gray-600 w-24 flex-shrink-0">{label}</label>
                      <input
                        type="number"
                        className="border rounded px-3 py-1.5 text-sm w-20 disabled:bg-gray-100"
                        placeholder="0–99"
                        value={val}
                        onChange={(e) => set(e.target.value)}
                        min={0}
                        max={99}
                        disabled={anyNumber}
                      />
                    </div>
                  ))}
                  <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer mt-1">
                    <input type="checkbox" checked={anyNumber} onChange={(e) => { setAnyNumber(e.target.checked); if (e.target.checked) { setPref1(""); setPref2(""); setPref3(""); } }} />
                    Any number is fine — I have no preference
                  </label>
                </div>
              )}

              {/* Reclaim current number (conditional — allow_reclaim defaults to true) */}
              {(wc?.allow_reclaim ?? true) && (
                <div>
                  <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                    <input type="checkbox" checked={claimedCurrentChecked} onChange={(e) => { setClaimedCurrentChecked(e.target.checked); if (!e.target.checked) setClaimedCurrentNum(""); }} />
                    I have a current jersey number I'd like to request again (not guaranteed)
                  </label>
                  {claimedCurrentChecked && (
                    <div className="flex items-center gap-2 mt-2">
                      <label className="text-xs text-gray-600">My current number:</label>
                      <input type="number" className="border rounded px-3 py-1.5 text-sm w-20" placeholder="0–99" value={claimedCurrentNum} onChange={(e) => setClaimedCurrentNum(e.target.value)} min={0} max={99} />
                    </div>
                  )}
                </div>
              )}

              <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={fcfsMadeToOrderChecked}
                  onChange={(e) => setFcfsMadeToOrderChecked(e.target.checked)}
                />
                <span className="font-bold text-red-600">
                  I understand this is a made-to-order product and cannot be exchanged or refunded if I select the wrong size.
                </span>
              </label>

              <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={fcfsDisclaimerChecked}
                  onChange={(e) => setFcfsDisclaimerChecked(e.target.checked)}
                />
                <span className="font-bold text-red-600">
                  I confirm my size and details are correct and understand that my preferences cannot be changed once submitted.
                </span>
              </label>

              <button type="button" onClick={handlePreorderSubmit} disabled={!fcfsDisclaimerChecked || !fcfsMadeToOrderChecked} className="w-full px-4 py-2 rounded font-semibold text-sm bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-gray-300 disabled:text-gray-600 transition-colors">
                Submit Preferences
              </button>
            </>
          )
        )}

        {/* Normal mode — not a pre-order window */}
        {widgetMode !== "retain_only" && preorderMode === "off" && !preorderNotOpenYet && <>

        {/* First Name */}
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">
            First Name <span className="text-red-500">*</span>
          </label>
          <input
            type="text"
            className="border rounded px-3 py-2 w-full text-base"
            placeholder="First name"
            value={firstName}
            onChange={(e) => {
              setFirstName(e.target.value);
              // Reset lookup if name changes
              setIsNewPlayer(null);
              setExistingPlayerJersey(null);
              setExistingPlayerInventoryId(null);
              setKeepExistingJersey(null);
              setPlayingUp(null);
              setMatchedPlayerId(null);
              setMatchedPlayerDisplayName(null);
              setMatchedPlayerDivisionCode(null);
              setMatchedPlayerTeamName(null);
              setIdentityConfirmed(null);
            }}
          />
        </div>

        {/* Surname */}
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">
            Surname <span className="text-red-500">*</span>
          </label>
          <input
            type="text"
            className="border rounded px-3 py-2 w-full text-base"
            placeholder="Surname"
            value={lastName}
            onChange={(e) => {
              setLastName(e.target.value);
              setIsNewPlayer(null);
              setExistingPlayerJersey(null);
              setExistingPlayerInventoryId(null);
              setKeepExistingJersey(null);
              setPlayingUp(null);
              setMatchedPlayerId(null);
              setMatchedPlayerDisplayName(null);
              setMatchedPlayerDivisionCode(null);
              setMatchedPlayerTeamName(null);
              setIdentityConfirmed(null);
            }}
          />
        </div>

        {/* Year of Birth */}
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">
            Year of Birth <span className="text-red-500">*</span>
          </label>
          <input
            type="number"
            required
            className="border rounded px-3 py-2 w-full text-base"
            placeholder="e.g. 2013"
            value={yearOfBirth}
            onChange={(e) => setYearOfBirth(e.target.value)}
          />
        </div>

        {/* Player gender — only asked for single/unisex-product clubs. Dual-product
            (mens/womens) clubs already know this from which Shopify product was bought. */}
        {needsGenderPrompt && (
          <div ref={genderPromptRef}>
            <label className="block text-xs font-semibold text-gray-700 mb-2 uppercase tracking-wide">
              Player's Gender <span className="text-red-600">*</span>
            </label>
            <div className="flex gap-2">
              {(["Female", "Male"] as const).map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setPlayerGenderAnswer(g)}
                  className={[
                    "px-5 py-2 rounded border text-sm font-semibold transition-colors",
                    playerGenderAnswer === g
                      ? "bg-indigo-600 border-indigo-700 text-white"
                      : "bg-white border-gray-300 text-gray-800 hover:bg-gray-50",
                  ].join(" ")}
                >
                  {g}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* New to club? */}
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-2 uppercase tracking-wide">
            New to this club?
          </label>
          <YesNoButtons value={isNewPlayer} onChange={(v) => setIsNewPlayer(v)} />
          <p className="text-xs text-gray-500 mt-1">Select "No" if this player has previously been registered with this club.</p>
        </div>

        {/* Player lookup spinner */}
        {lookingUpPlayer && (
          <div className="text-xs text-indigo-600">Looking up player record…</div>
        )}

        {/* Candidate picker — shown when multiple players share the same name */}
        {needsCandidateSelection && (
          <div ref={candidateSelectionRef} className="bg-amber-50 border border-amber-200 rounded p-3">
            <div className="text-sm font-semibold text-amber-900 mb-1">
              We found multiple players named <span className="font-bold">{firstName.trim()} {lastName.trim()}</span> in our records.
            </div>
            <div className="text-xs text-amber-800 mb-3">Which one are you?</div>
            <div className="flex flex-col gap-2">
              {playerCandidates.map((c) => (
                <button
                  key={c.playerId}
                  onClick={() => {
                    setMatchedPlayerId(c.playerId);
                    setMatchedPlayerDisplayName(`${c.firstName} ${c.lastName}`.trim());
                    if (c.currentJerseyNumber != null) {
                      setExistingPlayerJersey(c.currentJerseyNumber);
                      setExistingPlayerInventoryId(c.previousInventoryId);
                    }
                    setMatchedPlayerDivisionCode(c.divisionCode);
                    setMatchedPlayerTeamName(c.teamName);
                    setPlayerCandidates([]);
                  }}
                  className="text-left border border-amber-300 rounded p-2 bg-white hover:bg-amber-100 transition-colors"
                >
                  <div className="text-sm font-semibold text-amber-900">{c.firstName} {c.lastName}</div>
                  <div className="text-xs text-amber-700">
                    {c.currentJerseyNumber != null
                      ? `Current jersey: #${c.currentJerseyNumber}`
                      : "No jersey assigned yet"}
                    {c.ageGroup ? ` · ${c.ageGroup}` : ""}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Single-match warning — shown when the only match is rejected, in case
            the player's jersey number on file is stale from a previous season */}
        {showSingleMatchWarning && (
          <div ref={singleMatchWarningRef} className="bg-orange-50 border border-orange-300 rounded p-3">
            <div className="text-sm font-semibold text-orange-900 mb-3">
              This is the only <span className="font-bold">{matchedPlayerDisplayName}</span> we have on record at this club — if your jersey number looks out of date, you can still continue as this player.
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => setShowSingleMatchWarning(false)}
                className="flex-1 py-2 px-3 rounded border border-orange-400 bg-white text-orange-900 text-sm font-medium hover:bg-orange-100 transition-colors"
              >
                Go back
              </button>
              <button
                onClick={() => {
                  // Confirmed not them — clear all matched state and treat as new
                  setShowSingleMatchWarning(false);
                  setMatchedPlayerId(null);
                  setMatchedPlayerDisplayName(null);
                  setMatchedPlayerDivisionCode(null);
                  setMatchedPlayerTeamName(null);
                  setExistingPlayerJersey(null);
                  setExistingPlayerInventoryId(null);
                  setKeepExistingJersey(null);
                  setPlayerCandidates([]);
                  // Otherwise "New to this club? No" stays selected and the next
                  // "Find Available Numbers" click re-runs the lookup, finding the same
                  // rejected player again (an endless loop for the customer).
                  setIsNewPlayer(true);
                }}
                className="flex-1 py-2 px-3 rounded border border-orange-400 bg-white text-orange-900 text-sm font-medium hover:bg-orange-100 transition-colors"
              >
                Continue as new player
              </button>
            </div>
          </div>
        )}

        {/* Identity confirmation — shown when a matching player record is found */}
        {needsIdentityConfirm && (
          <div ref={identityConfirmRef} className="bg-amber-50 border border-amber-200 rounded p-3">
            <div className="text-sm font-semibold text-amber-900 mb-1">
              We found <span className="font-bold">{matchedPlayerDisplayName}</span> in our records.
            </div>
            {existingPlayerJersey != null && (
              <div className="text-xs text-amber-800 mb-1">Jersey on file: <span className="font-bold">#{existingPlayerJersey}</span></div>
            )}
            <div className="text-xs text-amber-800 mb-2">Is that you?</div>
            <YesNoButtons
              value={identityConfirmed}
              onChange={(v) => {
                setIdentityConfirmed(v);
                if (!v) {
                  // Single match: intercept before clearing — show warning in case
                  // the player rejected because their jersey number on file is stale.
                  if (matchedPlayerId !== null) {
                    setIdentityConfirmed(null);
                    setShowSingleMatchWarning(true);
                    return;
                  }
                  // No matched player — clear everything and treat as new
                  setMatchedPlayerId(null);
                  setMatchedPlayerDivisionCode(null);
                  setMatchedPlayerTeamName(null);
                  setExistingPlayerJersey(null);
                  setExistingPlayerInventoryId(null);
                  setKeepExistingJersey(null);
                  setPlayerCandidates([]);
                }
              }}
              yesLabel="Yes, that's me"
              noLabel="No, I'm someone else"
            />
          </div>
        )}

        {/* Keeping jersey? — only shown if existing player has a jersey */}
        {needsKeepPrompt && !lookingUpPlayer && (
          <div ref={keepPromptRef} className="bg-blue-50 border border-blue-200 rounded p-3">
            <div className="text-sm font-semibold text-blue-900 mb-2">
              Will you still be using your jersey #{existingPlayerJersey} this season?
            </div>
            <YesNoButtons
              value={keepExistingJersey}
              onChange={(v) => {
                setKeepExistingJersey(v);
                if (v === false) setPlayingUp(null);
              }}
              yesLabel={`Yes — I am keeping my existing jersey and purchasing this as an additional spare. I understand this additional jersey is supplied from pre-made stock with limited numbers available, and my current number is very unlikely to be one of them.`}
              noLabel={`No — This will be my only jersey for the season.`}
            />
            {keepExistingJersey === false && (
              <div className="text-xs text-blue-800 mt-2">
                Your old number will be released back to available stock once your purchase is complete.
              </div>
            )}
          </div>
        )}

        {/* Playing up? — only shown after keeping existing jersey is confirmed */}
        {needsPlayingUpPrompt && (
          <div ref={playingUpPromptRef} className="bg-violet-50 border border-violet-200 rounded p-3">
            <div className="text-sm font-semibold text-violet-900 mb-1">
              Are you also playing up an age group?
            </div>
            <div className="text-xs text-violet-700 mb-2">
              e.g. a U14 player also playing in U16 games and needing a separate jersey for those games.
            </div>
            <YesNoButtons
              value={playingUp}
              onChange={(v) => setPlayingUp(v)}
              yesLabel="Yes, playing up"
              noLabel="No, just need a spare jersey"
            />
          </div>
        )}

        {/* Team */}
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">
            Team
          </label>
          <select
            className="border rounded px-3 py-2 w-full text-base"
            value={teamChoice}
            onChange={(e) => setTeamChoice(e.target.value)}
            disabled={loadingTeams}
          >
            {orderedTeamOptions.map((t) => (
              <option key={t.id} value={t.id}>{t.team_name ? `${t.name} ${t.team_name}` : t.name}</option>
            ))}
          </select>
          {derivedAgeGroup && !loadingTeams && filteredTeams.length === 0 && (
            <div className="text-xs text-amber-800 mt-1">
              No teams found for {derivedAgeGroup} (for this club). You can still proceed with "Not assigned yet".
            </div>
          )}
        </div>

        {/* Preferred number */}
        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">
            Preferred Number (optional)
          </label>
          <input
            type="number"
            className="border rounded px-3 py-2 w-full text-base"
            placeholder="e.g. 23"
            min={0}
            max={99}
            value={preferredNumber}
            onChange={(e) => setPreferredNumber(e.target.value)}
          />
          <p className="text-xs text-gray-500 mt-1">Number preferences are not guaranteed.</p>
        </div>

        {/* Check & Suggest */}
        <button
          type="button"
          onClick={() => void handleFindNumbers()}
          disabled={loadingSuggest || lookingUpPlayer}
          className="w-full px-4 py-2 rounded font-semibold text-sm bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-gray-300 disabled:text-gray-600 transition-colors"
        >
          {loadingSuggest || lookingUpPlayer ? "Checking…" : suggestions.length > 0 ? "Refresh Numbers" : "Find Available Numbers"}
        </button>

        {/* Suggestions */}
        {suggestions.length > 0 && (
          <div ref={suggestionsRef} className="pt-1">
            <div className="text-xs font-semibold text-gray-700 uppercase tracking-wide mb-2">
              Suggested Numbers
            </div>
            <div className="flex flex-wrap gap-2">
              {suggestions.map((s) => {
                const active = selectedNumber === s.jersey_number;
                return (
                  <button
                    key={s.jersey_number}
                    type="button"
                    onClick={() => handlePickSuggestion(s.jersey_number)}
                    className={[
                      "px-3 py-2 rounded border text-sm font-semibold transition-colors",
                      active
                        ? "bg-emerald-600 border-emerald-700 text-white"
                        : "bg-white border-gray-300 text-gray-900 hover:bg-gray-50",
                    ].join(" ")}
                  >
                    #{s.jersey_number}
                    {s.reason && (
                      <span className="block text-[10px] font-normal">{s.reason}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Disclaimer — shown once suggestions are available */}
        {suggestions.length > 0 && (
          <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={disclaimerChecked}
              onChange={(e) => setDisclaimerChecked(e.target.checked)}
            />
            <span className="font-bold text-red-600">
              I accept responsibility for ensuring my playing number won't clash with other players in my team.
            </span>
          </label>
        )}

        {/* Confirm & Reserve */}
        {selectedNumber !== null && !pendingAllocationId && (
          <button
            type="button"
            onClick={handleReserve}
            disabled={!canConfirm}
            className="w-full px-4 py-2 rounded font-semibold text-sm bg-emerald-600 text-white hover:bg-emerald-700 disabled:bg-gray-300 disabled:text-gray-600 transition-colors"
          >
            {reserving ? "Reserving…" : `Confirm & Reserve #${selectedNumber}`}
          </button>
        )}

        {/* Post-reservation: prominent checkout prompt */}
        {pendingAllocationId && (
          <div className="mt-2 rounded-lg border-2 border-amber-400 bg-amber-50 p-4 text-center space-y-1">
            <p className="text-base font-bold text-emerald-700">✓ Jersey #{selectedNumber} reserved!</p>
            <p className="font-bold text-amber-900 text-sm">⚠️ Your order is NOT complete yet.</p>
            <p className="text-amber-800 text-sm">
              You must click <strong>Add to Cart</strong> and <strong>complete checkout</strong> to secure your number.
            </p>
            {expiresAt !== null && remainingSeconds > 0 && (
              <p className="text-sm font-bold text-amber-900">
                ⏱ Reservation expires in {Math.floor(remainingSeconds / 60)}:{String(remainingSeconds % 60).padStart(2, "0")} — complete checkout before time runs out or your number will be released.
              </p>
            )}
          </div>
        )}

        </>}
      </div>
    </div>
  );
};

export default JerseyWidget;
