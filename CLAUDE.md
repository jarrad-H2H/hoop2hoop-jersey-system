# H2H Jersey Number Allocator — Claude Code Context

This file is read automatically by Claude Code at session start. **Always read `ALLOCATION_LOGIC.md` before touching any code that involves numbers, clashes, players, or the widget.**

---

## What This Project Is

A Shopify-embedded widget that lets basketball players self-select a jersey number at purchase time, with automatic clash detection to prevent two players on the same team getting the same number. Built for Hoop2Hoop, who supply jerseys to basketball clubs on the Gold Coast and in Brisbane (Seahawks competition).

**Live URL**: Deployed on Vercel, embedded in Shopify product pages as an iframe.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React + TypeScript + Vite + Tailwind CSS |
| Backend / DB | Supabase (Postgres + RLS + Edge Functions) |
| Hosting | Vercel (frontend + API routes) |
| E-commerce | Shopify (product pages, checkout, webhooks) |
| Auth | Supabase Auth — admin panel only, no public signup |

**Supabase project name**: "Hoop2Hoop System"

---

## Repository Structure

```
src/
  components/
    JerseyWidget.tsx        ← Customer-facing widget (embedded in Shopify iframe)
    Importer.tsx            ← Admin: bulk-import BC CSV files
    StockPlanner.tsx        ← Admin: stock analytics, demand, purchase planning
    AllocationHistory.tsx   ← Admin: full allocation audit trail
    CompetitionGenderAdmin.tsx ← Admin: manage competition gender overrides
  pages/
    AdminDashboard.tsx      ← Admin shell / nav
    ClubManager.tsx         ← Admin: manage clubs + settings
    ClubOverview.tsx        ← Admin: per-club player/team overview
    Players.tsx             ← Admin: player records, inline YOB edit
    SalesHistory.tsx        ← Admin: Shopify order history
    BulkStockUpload.tsx     ← Admin: bulk stock entry
  services/
    allocation.ts           ← ALL clash/suggest/reserve logic (the brain)
    supabase.ts             ← Supabase client init
  types.ts                  ← Shared TypeScript types
api/
  shopify-sync.ts           ← Vercel API route: Shopify webhook handler (orders/paid)
  shopify/
    orders-create.ts        ← Vercel API route: Shopify orders/create webhook
ALLOCATION_LOGIC.md         ← Single source of truth for all jersey allocation rules
CLAUDE.md                   ← This file
```

---

## Database Schema (Key Tables)

### `clubs`
- `id` (uuid PK)
- `name`, `short_code`
- `is_client` (bool) — **widget only activates for is_client=true clubs**
- `competition_id` — links to which BC competition they play in

### `teams`
- `id` (uuid PK)
- `club_id` (short code, legacy), `club_id_uuid` (uuid FK to clubs)
- `name` — the BC division code, e.g. "14B.2" (Seahawks) or "14BC5" (Gold Coast). Clash checks and the widget's picked team match on this, so a whole division counts as one team for clashes
- `team_name` — the team within the division, e.g. "Boston" (null for Seahawks, whose code names the team). Added 2026-10-21: one row per team, and the widget's team dropdown shows "14BC5 Boston" / "14BC5 Crushers" (Celtics fields two teams in 14BC5). Built by `buildTeamList` in `bcImport.ts`, which each import uses to replace a club's teams for that competition
- `age_group` — e.g. "U10", "U12", "U14", "U16", "U18", "SLG", "Junior"
- `gender` — "Male", "Female", "Mixed" — parsed from the BC division at import (`team_gender_overrides` can override), authoritative for cross-pool checks
- `competition_id`

### `players`
- `id` (uuid PK)
- `club_id` (uuid FK to clubs)
- `team_id` (uuid FK to teams, nullable)
- `first_name`, `last_name`
- `year_of_birth` (nullable — BC CSV has no YOB; set only when player completes a widget purchase)
- `estimated_yob_min`, `estimated_yob_max` — derived at import time from age_group + season year
- `age_group` — the age group they played in at last import
- `division_code`, `team_name` — team identifiers (used for Plan B clash checking)
- `final_shirt` — their current jersey number (nullable)
- `bc_last_seen_at` — date of the last game in the BC report the player last appeared in; released once the club's newest report is 12+ months later (two seasons — ALLOCATION_LOGIC.md §5). `bc_last_seen_season` (import year) is informational only.
- `bc_player_id` — BC's own player identifier
- `gender` (nullable)

### `inventory`
- `id` (uuid PK)
- `club_id` (uuid FK)
- `jersey_number` (int)
- `size` (text)
- `status` — "Available", "Allocated", "Pending", "Written Off" (all title-case)
- `player_id` (uuid FK, nullable)

### `pending_allocations`
- `id` (uuid PK)
- `club_id`, `jersey_number`, `size`
- `player_first_name`, `player_last_name`, `year_of_birth`
- `expires_at` — 30-minute hold; expired rows are treated as released
- `status` — "pending" | "confirmed" | "expired"

### `allocations`
- Confirmed allocations (after Shopify payment webhook)
- `allocation_type` — "new" | "exchange" | "keep"

### `orders`
- Shopify order records, written by webhook

### `club_settings`
- Per-club settings: `min_order_qty`, `min_distinct_numbers`, `preferred_numbers` (jsonb array)

### `shopify_product_club_map`
- Maps Shopify product IDs → club UUIDs (one or two products per club: mens + womens)
- `product_type` — "default" | "mens" | "womens" (the stock pool); `gender` — "mens" | "womens" | "unisex"
- `only_age_group` — null, or e.g. "SLG": a product worn only by that age group's teams (Wolves' SLG jersey, 2026-12-03). The widget lists only those teams and, for SLG, always checks the SLG pool (ALLOCATION_LOGIC.md §2f)

### `competition_age_groups`
- Manual override table for edge cases in gender/cross-pool detection
- `teams.gender` is the primary source; this table is override-only

### `admin_users`
- UUID, email — controls who can access the admin panel
- Public signup is disabled; must be manually added

### `webhook_events`
- Idempotency log for Shopify webhooks (prevents double-processing)

---

## The Allocation Engine (`src/services/allocation.ts`)

**Always read `ALLOCATION_LOGIC.md` first.** Key functions:

### `suggestNumbersForClubRanked(input)`
Returns ranked list of available numbers for a club + size. Two code paths:
- **Team-aware path** (`hasTeamContext = true`): when `divisionCode`, `teamName`, or `ageGroup` is passed. Hard-blocks same-team numbers; penalises adjacent-age different-team numbers.
- **YOB-window path** (`hasTeamContext = false`): when no team context at all. Blocks any number held by a player within ±1 YOB window.

`hasTeamContext` is true if ANY of `divisionCode`, `teamName`, `ageGroup` is non-undefined. Since the widget always passes `ageGroup` when known, it is almost always in team-aware mode.

### `smartCheckNumber(clubId, jerseyNumber, options)`
Checks a specific number for clashes + stock. Same two paths as above.

### `lookupPlayerByName(params)`
Name + birth-year lookup for a returning player at a club, done inside the database (`widget_lookup_player`, Key Decision 20). Returns:
- `found`, `playerId`, `matchedFirstName`, `matchedLastName`
- `currentJerseyNumber`, `previousInventoryId`
- `divisionCode`, `teamName` — **Plan B**: the player's team from the DB record

### `reserveNumberForPurchase(input)`
Creates a `pending_allocations` row (30-min hold). Calls the `reserve_jersey` Postgres RPC (atomic, handles race conditions).

### `isAgeGroupCrossPool(clubId, ageGroup)`
Returns true if the age group has `Mixed` gender teams at this club AND the club has both a mens and womens Shopify product. Used to decide whether jersey numbers must be unique across gender pools.

---

## Widget Flow (`src/components/JerseyWidget.tsx`)

Customer-facing, embedded as a Shopify iframe. All searching fires **only on button click** — no auto-triggers.

**State machine:**
1. Size comes from Shopify variant selector (postMessage)
2. Player enters: First name, Last name, YOB, New to club? (Yes/No)
3. Click "Find Available Numbers":
   - If **returning player** (New = No) and not yet looked up → runs `lookupPlayerByName`
   - If player found → shows "Did you mean [name]?" identity confirm
   - If identity confirmed + player has existing jersey → "Still keeping #X?" prompt
   - If keeping jersey → "Playing up an age group?" prompt
   - Once all prompts answered → runs `suggestNumbersForClubRanked`
4. Player picks a number from the grid
5. Disclaimer checkbox appears: "I accept responsibility for ensuring my playing number won't clash with other players in my team."
6. Click "Confirm & Reserve" → `reserveNumberForPurchase` → sends postMessage to Shopify parent

**Plan B** (different-team clash exemption):
- When a returning player is confirmed AND their DB record has a non-null `division_code`, the widget passes `divisionCode`/`teamName` to the suggestion functions
- This activates team-aware mode: only same-team numbers are hard-blocked; ±1 YOB different-team numbers are allowed

**Playing up:**
- `effectiveAgeGroup` = `nextAgeGroup(derivedAgeGroup)` when `keepExistingJersey === true && playingUp === true`
- `yobForSearch` = `undefined` (bypasses YOB window, uses higher age group's window)

---

## BC CSV Import (`src/components/Importer.tsx`)

Imports Basketball Connect CSV files to populate `players` and `teams`.

**Two competition formats:**
- **Gold Coast Basketball**: Team name format `"JGC1 Celtics Leprechauns"` → divisionCode = "JGC1", teamName = "Celtics Leprechauns". Strategy: `gc_teamname`.
- **Seahawks BC**: Team name format `"Clippers 14B.2"` → club = "Clippers", divisionCode = "14B.2". Strategy: `north_gc`.

**Import modes**: Merge (update existing records) or Replace (wipe and re-import club).

**YOB estimation**: At import time, calculates `estimated_yob_min`/`estimated_yob_max` from age_group + season year. Updates `bc_last_seen_season`.

**Known quirk**: "Kings/Wildcats 10G.1 SH" is a combined team from an older Seahawks CSV (two clubs played U10G together). Their club is stored as `is_client = false` and the widget is inactive for them. Leave it as-is.

**LAGs = Lindisfarne**: from Summer 2026/27 BC names Lindisfarne's teams "LAGs" (e.g. "18BC3 LAGs Kings"). `CLUB_NAME_OVERRIDES` in `bcImport.ts` maps it so they update the existing Lindisfarne records instead of creating a new club (confirmed by Jarrad 2026-10-21).

**Mac text exports (found 2026-10-30)**: BC's 26 Oct 2026 CSV ("NGC October.3 2026.csv") came in Mac Roman, not UTF-8, and the xlsx copies made from it (NGC 26 Oct, GC 21 Oct) show "DÕAmico" for D’Amico, "MŸller" for Müller, "NoŽ" for Noé. Imported as-is these overwrite the right names on record. The importer now reads a file that isn't valid UTF-8 as Windows-1252 (`decodeCsvBytes`) and, when a name gives the Mac format away, decodes every accented name back (`repairMacRomanNames`); the preview lists the fixes. BC's raw CSV, an Excel "CSV UTF-8" or a plain Excel "CSV" all import correctly. Test: `scripts/test-import-shirt-rules.ts`.

---

## Shopify Integration

- Widget is embedded as an iframe on Shopify product pages via `buy-buttons.liquid` theme snippet
- Size is sent to widget via `postMessage` when variant changes
- On reservation, widget posts back: `{ type: "h2h:reservation:ready", jerseyNumber, pendingAllocationId }`
- At checkout, `pendingAllocationId` is sent as a line-item property
- Shopify fires `orders/create` webhook → Vercel route `api/shopify/orders-create.ts` → confirms allocation

**Product mapping**: Each club has 1–2 Shopify products mapped in `shopify_product_club_map`. Dual product support (mens + womens) was added in Task #33.

---

## Admin Panel

Accessed at `/admin/*` routes. Protected by Supabase Auth — user must be in `admin_users` table. Public signup is off.

Key pages: Club Manager, Club Overview, Players, Importer, Stock Planner, Allocation History, Sales History, Competition Gender Admin.

---

## Deployment

- **Vercel**: Auto-deploys from GitHub `main` branch. Environment variables: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `SHOPIFY_WEBHOOK_SECRET`.
- **Supabase**: Migrations tracked in `supabase/migrations/`. Apply via Supabase MCP or dashboard.
- To deploy: push to GitHub main → Vercel auto-builds.

---

## Pending Work

| # | Task | Notes |
|---|---|---|
| — | Map real Shopify products for every live client club | Dual mens/womens flow is fully built and verified live end-to-end 2026-06-23 (real checkout → webhook → player/inventory/orders). All 11 real `is_client=true` clubs currently have **zero** Shopify product mappings — use the admin Product Mapping page (fixed 2026-06-23 to set `product_type` correctly). Confirm per club/product whether unisex-only or dual, and the real size labels — never assume from another club/product. |

---

## Key Decisions & Non-Obvious Rules

1. **`is_client` flag**: All BC clubs are imported regardless. `is_client = true` is the only switch that activates the widget for a club. Flip it in the `clubs` table when a club goes live.

2. **Player inactivity** (rule changed 2026-10-15 to two seasons, measured from the club's newest BC report via `bc_last_seen_at` — see ALLOCATION_LOGIC.md §5; history below refers to the old year-based rule): `bc_last_seen_season < current_year - 2` = released. `bc_last_seen_season IS NULL` = treat as active (conservative — these are widget-purchase players who've never appeared in a BC import). **Bug fixed 2026-06-22**: this filter previously only applied in the YOB-window fallback path (`smartCheckNumber`/`suggestNumbersForClubRanked`'s `else` branch) — the team-aware path (the default whenever a team is known, i.e. almost always) never checked it at all, so a released player's old number could never free up in the common case. Fixed by applying the active-player filter directly in the SQL queries for both paths.

3. **YOB is null for BC players**: BC CSV has no YOB. The `year_of_birth` column on `players` is only populated when a player completes a widget purchase. Clash checking uses `estimated_yob_min`/`estimated_yob_max` for BC-imported players.

4. **Inventory statuses are title-case**: "Available", "Allocated", "Pending", "Written Off". Do not use uppercase or lowercase. **Critical bug fixed 2026-06-22**: the DB's `status_check` constraint never actually allowed `'Written Off'` or `'Pending'` as values — only `Available`/`Reserved`/`Allocated` (+ lowercase). Every order-confirmation write-off (releasing an old number for a new one) would have failed with a constraint violation in production. Fixed by widening the constraint.

5. **Written-off jerseys don't return to stock**: The physical jersey is gone. Only "Available" inventory can be allocated. **Related bug fixed 2026-06-22**: the anon RLS policy on `inventory` only exposed `status = 'Available'` rows, so `lookupPlayerByName`'s `previousInventoryId` (the returning player's currently-Allocated jersey, needed to write it off) always resolved to `null` in production — silently breaking this entire flow upstream of the constraint bug above. Fixed by widening the policy to also expose `Allocated` rows (still scoped to mapped clubs; `Written Off`/`Pending` remain hidden from anon).

6. **No 69**: Valid jersey numbers are 0–99 excluding 69 (99 usable numbers).

7. **Cross-pool check is actually two separate mechanisms (clarified 2026-06-23)**: (a) **same-team-pool uniqueness** (`isAgeGroupCrossPool` / `smartCheckNumber` / `suggestNumbersForClubRanked`) — fires purely from `teams.gender = 'Mixed'` or the `competition_age_groups` manual override, requiring jersey numbers to be unique across ALL teams in that age group at a club. This applies regardless of Shopify product setup. (b) **cross-product stock uniqueness** (`reserve_jersey`'s `v_is_mixed AND p_product_type IN ('mens','womens')` check) — additionally blocks the same number across a club's mens/womens Shopify stock pools at reservation time, but only fires for clubs with both products configured.

8. **`teams.gender` is authoritative** for cross-pool detection, not `competition_age_groups`. The latter table is manual override only.

9. **Reservation hold is 30 minutes** (changed from 15 in Task #35 — checkout took 13 of 15 in testing).

10. **Race conditions**: Jersey reservation uses a Postgres RPC `reserve_jersey` (atomic). Never bypass this with a direct INSERT to `pending_allocations`.

11. **Admin auth**: The `admin_users` table controls access (`is_admin()` in RLS; `is_super_admin` = can manage users). Add staff from Admin → User Management: **Create Invite Link** (tick "Full admin" for super admin) makes a one-time link to `/reset-password?token_hash=…&type=invite` that the super admin emails to the person themselves; they choose their own password there (Reset Password does the same with `type=recovery`). Links work once and expire with the project's email OTP expiry (~1 hour). **Fixed 2026-10-18**: invites used Supabase's own email (no redirect, no set-password step) and never worked — Cathy's invite and reset links both failed and her account was never confirmed. Also found **public sign-up switched ON** in Supabase (Authentication → Sign In / Providers → "Allow new users to sign up" must stay OFF — invites still work with it off) and `preorder_requests` open to any logged-in user (now `is_admin()` like every other table). `ProtectedRoute` only checks for a session, so table policies are what keep non-admins out.

12. **Never assume product config or size labels across clubs/products**: confirmed 2026-06-23 — garment patterns (and therefore size labels) vary per club and even per product within the same club (e.g. a unisex singlet and its dual-product female counterpart can use completely different size ranges — Hoop2Hoop's unisex uses YXS/YS/YM/YL/XS/S/M/L/XL/2XL/3XL, NOT the youth-numbered G6...22 set used by its female product). Always confirm directly with the user whether a club is unisex-only or unisex+female dual-product, and what the actual size labels are for each product, before setting up `club_sizes`/inventory. Never copy/duplicate another product's or club's size set as a shortcut.

13. **`club_sizes` is scoped by `(club_id, size_label, product_type)`**: a size label can be reused across product types (mens/womens almost always share the same size names with separate stock pools). **Bug fixed 2026-06-23**: the original unique constraint was `(club_id, size_label)` only, which made the multi-product design impossible the moment two product types shared a size label. Fixed by widening the constraint to include `product_type`.

14. **`inventory.allocated_player_id` is only set for admin-page allocations (noted 2026-10-07)**: jerseys bought through the widget/webhook leave it NULL, so anything that frees stock "by player id" silently matches nothing for them. This is why Admin → Allocation "End allocation" and "Exchange" used to log "freed #X" while the jersey stayed Allocated (found via a Celtics return, Iyrah Nicholson #82). Fixed with `releasePlayerJersey()` in `allocation.ts`: frees by player link first, then falls back to the player's `pending_allocations` purchase record (with a guard so a row since re-bought by someone else is never freed). Use it for any new "release a player's jersey" code. The webhook itself still doesn't set `allocated_player_id` (deliberate: not changed).

15. **BC gives every player a new `Player Id` each season; `User ID` is the stable person key (found 2026-10-13, Wolves)**: the importer's Merge used to match on Player Id only, so each new season duplicated every returning player (old number + team still blocking, two records in name lookup). Merge now matches returning players by `bc_user_id` within the club (`planReturningPlayers` in `src/services/bcImport.ts`, see ALLOCATION_LOGIC.md §13) and updates them in place. Players absent from an import are deliberately kept (they may be sitting a season out). Records imported without `bc_user_id` must be backfilled from that season's CSV before the next season's Merge. **Never Replace with the full Seahawks file** — Replace deletes all players at every club in the file, including clubs that also have players from other competitions (e.g. King's).

16. **North Gold Coast rules are competition-scoped (agreed 2026-10-14)**: for clubs playing in a competition with `competitions.ngc_clash_rules = true` (only North Gold Coast Seahawks), (a) Super League Girls is one number pool per club, (b) boys' and girls' teams never block each other unless Mixed, (c) the importer counts SLG as aged 12+. Never apply these to Gold Coast Basketball clubs (Celtics, Blades). Details: ALLOCATION_LOGIC.md §2f; test: `scripts/test-ngc-rules.ts`.

17. **Guarded products can't be bought without the allocator (added 2026-10-14, Logan Thunder)**: two Logan Rep Player Pack orders (#H2H2412338, #H2H2412581) were bought with no allocator data because the Add to Cart lock only arrived after the iframe loaded (it was `loading="lazy"` and the lock waits on a Supabase lookup), so any visitor who clicked first, or whose browser never loaded it, could buy. `public/widget.js` now has `GUARDED_PRODUCT_IDS`/`GUARDED_PRODUCT_HANDLES` (started with the two Logan packs; every active club's products since 2026-10-20, see below): those pages lock Add to Cart immediately, load the iframe eagerly, re-lock if any app re-enables the button, block click/submit and `/cart/add` fetch/XHR for that product until the widget confirms, accept only browser-delivered (`isTrusted`) widget messages, and allow exactly ONE add per confirmation. If the iframe never answers the button stays locked with a visible "didn't load" message. Everything else about other products is unchanged. Server side, `api/shopify/orders-create.ts` `flagUnallocatedLines` records any line for a `widget_config.require_widget = true` club's product that still arrives with no allocator data as an `unmatched` preorder row and flags the Shopify order note. **Since 2026-10-20 every product mapped to an active client club is guarded, and every active club has `require_widget` (Jarrad: apply to all active clubs). When a club goes live or a new product is mapped, add its product id + handle to `GUARDED_PRODUCT_HANDLES` in widget.js AND set `require_widget` on the club.** The guard's "not open" notice keys off the widget's `preorderNotOpen` flag (stock clubs always have `preorder_mode` off, so it must not key off that). To un-guard (e.g. end of season), remove the ids from widget.js. Residual risk that no storefront script can close: a customer whose browser blocks `widget.js` itself, a click in the moment before Shopify loads it (it's a ScriptTag that runs after the page loads, usually under a second), or anyone calling Shopify's cart API directly, still reaches checkout, and the webhook net is what catches them. Tests: `scripts/test-allocator-safety-net.ts`. The orders webhook also no longer re-points a pre-allocated request that is already linked to a different order when stale cart attributes ride along on a new cart.

18. **Website purchases and BC records are joined, not duplicated (2026-10-15)**: (a) a returning player confirmed at "Did you mean…?" carries that profile id through `reserve_jersey` (`p_player_id`) to `pending_allocations.player_id`, and the order webhook updates that profile instead of creating a new one (BC profiles have no birth year, so the old name + birth-year search never found them) — except a second jersey with a different number while keeping the old one, which still gets its own record. (b) The BC importer links a website buyer's profile (no BC IDs) to their first BC registration by club + name + birth year fitting the age group (`linkWebsiteBuyers`) — when a kid has several website profiles (a club team list loaded without numbers + their purchase) it picks the one with the number (two jerseys: the one BC also shows) and retires the numberless copies unless a sale/stock jersey/pre-order points at them (2026-10-21) — and never replaces a number we sold the player in the last 12 months — website purchase or pre-order number (`soldNumberCheck`; 2026-10-21, Jarrad: keep our record — Celtics' grading report showed 17 sold numbers differently, e.g. Nate Beecham bought #82, BC #41); the import summary lists those to check with the club. Imports also never let a BC #0 replace a number we hold and ignore numbers outside 0–99. See ALLOCATION_LOGIC.md §12–13.

19. **The public key can't touch `pending_allocations` (2026-10-18)**: its anon policies let anyone with the key from the widget page read every buyer's name and birth year (172 rows, 12 clubs) and insert rows past `reserve_jersey` — fake holds that block numbers, or fake "purchased" rows that the BC importer and End allocation trust. Both policies are dropped. The widget reads live holds through `widget_reservation_holds` (number, birth year, team, status, expiry; no names) and a returning player's own purchased jersey through `widget_own_purchased_jersey` (exact name match inside the database, returns only the jersey id). `reserve_jersey` also caps every hold at 30 minutes whatever the caller asks (it used to accept any length, so a jersey could be held for years). Anything new the widget needs from this table goes through a SECURITY DEFINER function, never a new anon policy. Test: `scripts/test-reservation-privacy.ts`.

20. **The public key reads only the clash columns of `players` (2026-10-19)**: it could read every column at mapped clubs (2,686 records: names, teams, numbers, BC IDs, and exact birth years of website buyers). Anon now has column-level SELECT on `id, club_id, final_shirt, year_of_birth, estimated_yob_min, estimated_yob_max, age_group, division_code, team_name, team_id, deleted_at, bc_last_seen_at` only (`20261019_players_anon_clash_columns_only.sql`): a column the widget needs later must be granted there, and `select("*")` on players fails for anon. `smartCheckNumber` returns clash names only with `includeNames` (admin pages, signed in). The returning-player lookup runs in `widget_lookup_player`; typed text is never a pattern, and names are compared ignoring capitals, spaces, hyphens, apostrophes and accents (`player_name_key`/`player_name_parts`). Every exact name match comes back (whatever the birth year); otherwise ONE player whose surname or part of a double surname matches and whose birth year fits (exact, or age-group range plus one group of playing up), closest first name first, so "Mike Smith" born in the right year finds Michael Smith-Williams (agreed with Jarrad). `reserve_jersey` keeps a confirmed profile (`p_player_id`) only under the same rules; before, it needed an exact first OR last name, so near-name confirmations were dropped and the order created a duplicate profile, and a typed `%` passed for any profile. Test: `scripts/test-player-privacy.ts`.

19. **Return to Stock can restore a Written Off jersey (2026-10-19)**: the order webhook auto-writes-off a player's old jersey when they buy a replacement and say they aren't keeping it (`keep_existing_jersey = false`), so if that jersey later physically comes back it is still `Written Off`. Admin → Allocation → Return to Stock still frees an `Allocated` jersey first; if the only match is `Written Off` it changes nothing and the page asks "has it physically come back?"; OK restores it to `Available` (logged as a return). Same for every club. Test: `scripts/test-return-to-stock.ts` (in-memory, never touches live data). Found via Celtics Frankie Hunter's #88 (G10), refunded 2026-10-19.

21. **`/api/shopify-sync` requires a signed-in admin (2026-10-19)**: it holds the service-role key and Shopify admin token and used to run for anyone who knew a club UUID. It now needs `Authorization: Bearer <session access_token>` of a user in `admin_users` (401 no/invalid token, 403 not an admin), the same check as `api/preorder/sync-orders.ts`. Both callers (Bulk Stock Upload and Inventory Manager) send the token. Any new route that uses the service-role key or Shopify token must do the same. Test: `scripts/test-shopify-sync-auth.ts` (runs the real handler against a local stand-in for Supabase; no live data or Shopify).

22. **Which form the widget shows (2026-10-20)** — checked in this order: club not `is_client` → nothing; product mapping `widget_mode = retain_only` → made-to-order re-order form; `preorder_mode` closed/locked → "Pre-orders are now closed"; open + `allocation_type = pre_allocated` → find-my-number form; open + `fcfs` → 3-preference form; **off + Club Manager Order Mode (`widget_config.order_mode`) fcfs/pre_allocated → "Pre-orders aren't open yet"** (it used to fall back to the stock form, which a pre-order club has no stock for — Gladstone Senior Domestic); otherwise off → stock form. `allocation_type` defaults to `fcfs` on every club, so only `widget_config.order_mode` says a club is a pre-order club. Setting Order Mode in Club Manager does **not** open the window: open it in the Pre-Order Manager, which now refuses until an active season is set (the webhook saves pre-orders to `clubs.active_preorder_season`; with none they're saved without a season and never appear in the manager). If the customer changes size after submitting the FCFS form, the widget re-sends the details with the new size; before, the cart line was the new size while the pre-order record kept the old one (Gladstone test). With age group mode "None" the widget still derives junior groups from YOB (adults become "SLG", each group a separate pool), so a single-pool club needs `auto_yob` with one catch-all group (Gladstone: "Senior").

23. **Ages count from the season year, not the calendar year (2026-10-21)**: Basketball Queensland ages players by the season's registration year, printed on every BC report row ("2027 BQ Player" for Summer 2026/27), so a 2013-born plays U16 this summer. Using the calendar year showed every odd-year-born child the age group below theirs (Celtics: Oscar Wen, born 2013, on 16BC4 Green, saw only U14 teams). The importer reads the year from the report (`seasonAgeYear`) and saves it as `competitions.age_year`; the widget, clash engine (`clubSeasonYear`, falls back to the calendar year for clubs without BC teams) and `reserve_jersey` all use it, and the team dropdown also lists the age group above. The admin Stock Planner (buyers' age group by size, restock number exclusions) and the new-uniform pre-order number plan (clash windows per birth year) use it too, since the stock they plan is worn under this season's age groups (Jarrad 2026-10-21). Never use `new Date().getFullYear()` for an age again. ALLOCATION_LOGIC.md §3. Test: `scripts/test-season-year.ts`.

24. **A reserved number is held in ONE size (2026-11-16, Wolves)**: order H2H2413715 (George Bartle) reserved 5XS #10. The size was switched to 4XS before Add to Cart, and the order bought a 4XS "#10" that didn't exist. Neither the storefront nor the webhook ever compared sizes. Now:
    - **`public/widget.js`** records the size of each reservation and pre-allocated confirmation. If the page size changes before the add, it drops a reservation, re-locks Add to Cart and tells the widget (`h2h:confirmedSizeChanged`). It also refuses a guarded `/cart/add` of a variant in any other size. A pre-allocated confirmation isn't dropped (its number doesn't depend on size, and locking would get in the way of the Simple Bundles pop-up); the widget is told so it can re-save the size.
    - **The widget** releases a dropped hold at once through `release_reservation` (anon-callable SECURITY DEFINER; frees only an unpaid hold, by its random id; deletes a made-to-order placeholder), then asks for a number in the new size. A pre-allocated record is re-saved in the new size through confirm-size, using the id confirm-size returned.
    - **After the add**, size changes are ignored: the cart line already has the size the number was held in. The FCFS size re-send is marked `resend` for the same reason, so it no longer re-opens a second add.
    - **`api/shopify/orders-create.ts`** (`boughtSizeDiffers`, `resolveSizeMismatch`) handles any reserved line still bought in another size (Jarrad chose auto-fix over flag-only, 2026-11-16, so the jersey actually owed doesn't stay on sale):
      - If the same number is free in the size bought, for the same product type, it is allocated instead, and the order note says "SIZE CORRECTED #n". The held jersey goes back on sale only while the hold was still live; after expiry it may already be someone else's. It's the same number, so there's no clash question.
      - A made-to-order record just takes the size bought.
      - Otherwise the allocation isn't changed: an error event plus "SIZE MISMATCH #n" in the order note, for a person to choose a number.
    - **`expire_pending_allocations()`** now deletes expired made-to-order placeholders. It used to set them `Available`, creating stock that doesn't exist. Only `Allocated` stock goes back on sale.

    George was given 4XS #11 by hand: database and Shopify stock were both corrected. Tests: `scripts/test-size-change.ts`; the release and expiry functions were checked in a rolled-back transaction on the test club. ALLOCATION_LOGIC.md §6.

25. **The pre-allocated "Find My Record" lookup shows a child only if the typed NAME fits (2026-11-17, Gold Coast Rep U14 launch)**: `api/preorder/lookup-preallocated.ts` (Gold Coast Rep, Logan Thunder Rep, test club) used to score a record from name similarity plus 30 points for an exact birth year (10 within a year) against a threshold of 40, so once the U14 records carried birth years, any typed name + year listed up to three other children of that year with their full names and numbers (every one of 3,898 replayed searches for names not on the list did). It now follows the standard lookup rule (§12 / rule 20): same first name + surname shows every such record (max 3); otherwise ONE record, only if the surname (or a word of a double surname) fits and the birth year is the record's, or the first name is close and the surname is the same or one slip away with a matching birth year (or none on the record to compare). A birth year or a first name on its own never shows anyone. Stored birth years are fine to keep (they are the second key). **Extended 2026-11-18 (Jarrad, after testing a boy's name on the girls' page and after real swapped-name cases):** (a) a name that is right apart from ONE slip (the other name exact) is found whatever birth year was typed ("near-exact"); two slips at once still need the right year; (b) first name and surname typed the wrong way round are found when the birth year fits; (c) the wrong-page pointer: nothing on this product's list but both names fit a record on the club's other list → the answer carries `otherProductType` (and nothing else from that list) and the widget says "That name is on the boys' list… please order from the boys' jersey page instead", keeping a small "I still want to order this jersey" link into the club-confirms fallback. A sibling or twin sharing only the surname + birth year never triggers the pointer. Replayed on the real roster: 5,801 searches for names on neither list still show nobody and fire no pointer. Details and replay numbers: ALLOCATION_LOGIC.md §12b. Test: `scripts/test-preallocated-lookup.ts`.

26. **Northside Wizards QSL: first FCFS club on pack pages and with men's + women's products (2026-12-09)**: club "Northside Wizards QSL" (`83862276-…`), first-come-first-served 3-choice form, season `QSL 2027`, one catch-all age group "QSL" (any age), printed surname on, no gender question, no "current number" tickbox, `require_widget` on. Products: MALE 15613394256171 and FEMALE 15616140607787, both Simple Bundles packs at $0 (Wizards are invoiced). Each pack has separate HOME and AWAY jersey sizes; `bundle_jersey_property` is the HOME one, so the pre-order record keeps the Home size only (the Away size is on the Shopify order). Two fixes made for it:
    - **The order webhook never recorded which product an FCFS pre-order came from**: it read `jersey_gender`, a mapping column that doesn't exist, so `preorder_requests.product_type` was blank for every FCFS request (Gladstone, Blades). Now it reads `product_type` and fills `gender` from it (mens → Male, womens → Female) when the widget doesn't ask.
    - **`widget.js` now snapshots the cart on `h2h:preorder:ready` on pack pages** (only the pre-allocated messages did). Without it the Simple Bundles post-add watcher could put the details on a pack already in the cart. Checked live with a men's pack in the cart, then a women's pack added: each line kept its own details.
    The packs were created in Shopify's General shipping profile, so checkout only offered paid Aramex/AusPost. They were moved into the "Northside Wizards, Bobcats, Crusaders…" profile, which has the free "Collect from Northside Wizards Indoor Sports Centre, Zillmere" rate (new club products need the same: check the shipping profile before opening). End-to-end test order H2H2414482 (Jarrad, $0, kept on purpose; don't cancel it) recorded `product_type = mens`, `gender = Male`.
    Wizards confirmed men and women **may share numbers**. The FCFS allocator used to pool by age group only, so with one "QSL" group nobody would have shared. A club setting now handles it: Club Manager → "Men and women can share numbers" (`widget_config.mens_womens_share_numbers`, on for Northside only). It splits each pool by the product bought (or gender), and an order with neither still blocks both sides. See ALLOCATION_LOGIC.md §17; test: `scripts/test-fcfs-mens-womens.ts`. **Allocated 2026-12-15 by team, not with the built-in allocator.** Wizards' rule: numbers need only be unique **within each team**. The five teams are QSL1 Men, QSL YL1 Men, QSL YL2 Men, QSL1 Women and QSL YL1 Women, from "2027 QSL1 & QSL YL.xlsx" in the Northside 2027 TEAM LISTS folder. Two exceptions:
    - **Two-way women** (6, marked on the QSL1 Women list) keep one number across both women's teams.
    - **96–99 are kept for blood sets**: 4 per team (light + dark jersey + shorts, no surname). Sizes are on the report's Blood sets sheet; they aren't orders.

    All 65 orders were set to `allocated` (not locked) with a one-off script; the club's own list was then checked against it:
    - 59 numbers were identical.
    - Two places differ, and the club's version was kept because it gives everyone one of their 3 choices:
      - YL1 Men: Jacob "Jake" Mells gets his 3rd choice #11, so Toby Jones gets #3 and Ben Fraser his #0.
      - YL2 Men: Chuky Ofili gets **00** (`jersey_number_display`), so Joshua Connell gets #1. That team also has Quinn Morrison on #0; Jarrad confirmed 0 and 00 can both be used in one team (2026-12-16).
    - Train-on players (POLOS ONLY tab) who bought packs are numbered in the team they train with: Jaxon Johnsen and Chuky Ofili (YL2 Men), Ines Munoz Silvestre (YL1 Women).

    **Printed names are always exactly what the customer typed in the widget's printed-surname field** (Jarrad, 2026-12-15, all clubs). Team-list spellings are only used to work out who an order is (its team), never to change or question the printed name. So Ella and Zara print LOWRIE (list: Lowry), and Isaiah prints COLEMAN (list: Pax-Coleman). "Jacques van der Westhuizen" on a women's pack was placed as Erin (QSL1 Women) and prints VAN DER WESTHUIZEN.

    7 listed players have no order. Report: `exports/Northside Wizards QSL 2027 - number allocation.xlsx` (untracked, has names).

    **Locked 2026-12-16** (Jarrad, "Lock them now"): Confirm & Write to Orders created 65 player records with their numbers and 65 Allocated jerseys (41 mens, 24 womens), set the club to Locked, and every one of the 65 Shopify orders now has one "JERSEY ALLOCATIONS:" line (see rule 30 for the first attempt failing). Megan Stanley's order note (H2H2414583) asks for a size-12 playing shirt (shorts 10, polo XS), but her record says size 10: settle it before production. Club-facing report: `exports/Northside Wizards QSL 2027 - final numbers.xlsx`.

    **A late Northside order must be numbered by hand per team.** The built-in allocator pools all men (or all women) together, which is stricter than Wizards need.

27. **Logan Thunder Rep moved from pre-allocated to first-come-first-served with 3 number choices (2026-12-11)**: its U18 and U16 rounds (pre-allocated rosters, 150+ paid orders, status `allocated`, not yet locked) are done; the next rounds are U14 now and U12 in a few months, run like Northside Wizards QSL: `allocation_type = fcfs`, `widget_config.order_mode = fcfs`, `collect_prefs` on, `allow_reclaim` off, no gender or new/returning question, printed surname on, `require_widget` on (packs stay guarded, rule 17), and `mens_womens_share_numbers` on (Logan's earlier boys' and girls' lists share numbers, so a boy and a girl can both be #7; **confirm with Logan**). The age group is a fixed window (`age_group_mode = window_set`, `current_window_age_group = U14`): everyone ordering in the window is U14 whatever birth year they type. **To run U12 later:** close the window, then in Pre-Order Manager choose U12 and Open (or set `current_window_age_group`). Season stays `2026/2027`, so allocated U16/U18 rows seed the taken numbers (pooled per age group + side, plus the ±1 birth-year rule across age groups). The old pre-allocated keys (`require_yob`, `restrict_to_window_age_group`) are left in place and do nothing in FCFS mode; setting `allocation_type` back to `pre_allocated` restores the old flow. **Pre-Order Manager fix, same day:** "Generate Allocation Report" is now offered whenever orders are pending; it used to require nothing in the season to be allocated yet, which hid it for Logan (150+ allocated rows). **Finalising caution:** "Confirm & Write to Orders" locks EVERY `allocated` row in the season, so after the U14 round it also finalises the U16/U18 pre-allocated rows (writes final shirt + inventory, and updates their Shopify order notes). That completes what the pre-allocated flow's own final step would have done, but know it before pressing it. **Age groups independent (same day, Jarrad: "make U14 independent of U16"):** Logan has `widget_config.age_groups_independent = true` (Club Manager → "Age groups are independent"), so the allocator skips the ±1 birth-year check across age groups for Logan: a number held by a U16 player never blocks a U14 (or U12) player, whatever their birth years; two players in the SAME age group still can't share. Before this, U16 players born 2012–2013 blocked the oldest U14s' choices. It is club-wide, so it also covers U12 later. Test: `scripts/test-fcfs-age-independent.ts`.

28. **Pre-Order Manager → "Check Against Team List" (2026-12-11, for Logan Thunder's U14 round)**: a pre-order club that takes orders with no roster (Logan) later receives team lists. The button (shown whenever a season has orders) opens `src/components/TeamListCheck.tsx`: upload one or several Excel/CSV lists, pick an age group (defaults to the open window's), and it sorts the paid orders into **Matched**, **Please check** (spelling slip, nickname/short form, names the wrong way round, or birth year differs; nicknames that aren't the start of the name, like Tom for Thomas, come from the `NICKNAMES` list, added 2026-12-15 after the real Logan U14 list showed Tom Uhlmann as not on it; Jake for Jacob and endings that sound the same, like Lowrie/Lowry or Lillee/Lilly, added the same day from the Northside QSL list), **Not on the team list**, **Ordered twice**, and lists players on the lists **with no order yet**; the report downloads as Excel. It is **read-only**: it never changes an order. The logic is `src/services/teamListCheck.ts` (`parseTeamListWorkbook`, `checkOrdersAgainstTeamList`): it finds the name columns itself (First name + Surname, or one Name/Player column, with "Surname, First" handled; Team and Year of birth/DOB are optional; with several sheets the sheet name is the team; a list with no header uses column A), ignores case, accents and apostrophes, and never treats a brother (same surname, different first name) as a match. Unpaid pre-allocated roster rows (`needs_size`) are not treated as orders. **Workflow for a no-roster club: close the window, check against the lists, remove non-players (delete their row in the Manager with the trash icon AND cancel the order in Shopify: cancelling in Shopify does NOT remove the row, see rule 29), THEN run Generate Allocation Report**, so non-players never take numbers. Test: `scripts/test-team-list-check.ts` (43 checks, in-memory).

29. **Shopify order cancellations never reach this system (found 2026-12-11)**: `api/shopify/orders-cancelled.ts` (added 2026-09-02) deletes a cancelled order's `preorder_requests` rows and returns its stock-mode jersey to Available, and logs every run to `webhook_events` (topic `orders/cancelled`). There has never been a single `orders/cancelled` event (1,071 `orders/create` events since June, none for cancellations), although 8 orders were cancelled in Shopify between 2 Sept and 11 Dec. So **cancelling an order in Shopify does not remove its pre-order rows or free its stock jersey**. Known leftovers on 2026-12-11: Northside Wizards QSL still has the cancelled test order H2H2414482's row ("Jarrad Petterwood", pending, would take a number in the allocation), and Blades order H2H2413104 (cancelled 26 Oct) still has its jersey Allocated. Likely cause: the Order cancellation webhook was never added in Shopify admin (Settings > Notifications > Webhooks, URL `https://hoop2hoop-jersey-system.vercel.app/api/shopify/orders-cancelled`, JSON), or it is signed with a different secret (the handler returns 401 without logging on a bad signature). The Admin API can't list admin-created webhooks, so it can't be checked from here. Until it's fixed: after cancelling a pre-order, delete its row in the Pre-Order Manager (trash icon); after cancelling a stock-mode order, use Admin > Allocation > Return to Stock.

30. **Locked numbers go to Shopify one order at a time (2026-12-16, Northside lock)**: Confirm & Write to Orders locked Northside's 65 rows, but "0 Shopify orders updated (65 errors)". `api/preorder/sync-orders.ts` sent every order to Shopify at once. Shopify's REST allowance (a 40-call bucket refilling at 2 a second) ran out on the reads, so every write was refused. The same would have hit Logan's 150+ rows (rule 27). Now:
    - the server handles orders one at a time, waits and retries on 429 (`shopifyFetch`), and stops starting new ones after 45 s;
    - the page sends groups of 10 (`sendNumbersToShopify` in `PreOrderManager.tsx`, for both Lock and Re-sync) and shows the first error in words;
    - the note is built by `buildOrderNote`, which replaces an earlier "JERSEY ALLOCATIONS:" block instead of adding another, so Re-sync can be pressed again safely. Everything else in the order note is kept.

    Northside's 65 notes were re-sent from the page in groups of 4; all went through. Test: `scripts/test-sync-orders-note.ts`.
