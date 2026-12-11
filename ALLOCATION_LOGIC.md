# H2H Jersey Number Allocator — Allocation Logic Bible

This document is the single source of truth for all jersey number allocation rules.
**ALWAYS read this before writing any code that touches numbers, clash checking, players, or the widget.**
Update this file whenever new rules are agreed, then update the code to match.

---

## 1. The Number Pool

- Valid jersey numbers: **0–99, excluding 69** = **99 usable numbers**
- The same number CAN be held by multiple players simultaneously across the same club
- Uniqueness is only required **within a team**
- Club-wide blocking is explicitly wrong — most clubs have 100+ members across many teams

---

## 2. Core Clash Rules

### 2a. Hard Rule — Same Team
- No two players on the **same team** can share a number
- "Team" = a specific team in a specific division (e.g., Blades U12B Team 1)
- Same club, different teams = same number is **allowed** (subject to YOB soft rule)

### 2b. Soft Rule — ±1 Year YOB Proxy (New / Unknown Players)
- When the player's team is unknown (new player, not found by name lookup), ±1 year YOB is the proxy for same-team risk
- If any existing holder within ±1 YOB year already holds that number, do NOT suggest it
- The ±1 year window is derived from the Age Group Clash Windows table (Section 3)
- **Bug fixed 2026-06-22**: `hasTeamContext` in `smartCheckNumber`/`suggestNumbersForClubRanked` used to flip true whenever `ageGroup` was supplied — but the widget always supplies `ageGroup` once YOB is known, even for "I don't know my team" players. That routed unknown-team players into the team-aware branch (which only soft-warns on age-group adjacency) instead of this hard-blocking YOB-window rule, silently disabling the documented safety net. Fixed: `hasTeamContext` now requires an actual `divisionCode`/`teamName`, not just `ageGroup`.

### 2c. Plan B — Different Team Override
- A ±1 year YOB clash is **acceptable** if both players are confirmed on **different teams**
- Plan B is **only possible for returning players** found by name lookup (we need to know their team)
- New players (not found in DB) cannot benefit from Plan B — the soft rule applies conservatively
- **Implemented**: `lookupPlayerByName` returns `divisionCode` + `teamName` from the player record; widget stores these and passes them to `suggestNumbersForClubRanked` / `smartCheckNumber` when the player is confirmed; this activates the team-aware path (only same-team numbers are hard-blocked; different-team numbers are allowed even within ±1 YOB window)

### 2d. Girls Merge-Bucket Matching
- The widget derives a NEW player's age group from YOB alone, via the standard ladder (U10/U12/U14/.../U18) — it has no gender input, so it never outputs "Junior" or "Open Girls" directly
- But existing Gold Coast girls players are imported with `age_group = "Junior"` or `"Open Girls"` (merged divisions — see Section 3)
- Without reconciliation, a new 13-year-old girl (derived "U14") would not be flagged as same/adjacent age group against an existing "Junior" player, even if they're on the same team
- **Implemented**: `ageGroupBucketSiblings()` / `isSameMergeBucket()` in `allocation.ts` treat `{U14, U16, Junior}` and `{U18, Open, Seniors, SLG, Open Girls}` as equivalent for all same-age-group / adjacent-age-group / cross-pool comparisons. Safe for boys too — "Junior"/"Open Girls" labels never appear on boys' teams structurally, so this can't introduce a false match for them
- **Bigger bug fixed 2026-06-22 — Junior/Open Girls teams were entirely unselectable**: the merge-bucket fix above only covered clash *comparisons*, but the team-selection dropdown itself (`JerseyWidget.tsx`'s `filteredTeams`) had no concept of "Junior"/"Open Girls" at all — `normalizeAgeGroup()`/`inferTeamAgeGroupFromName()` can only parse numeric U-bands and "SLG", so a team literally labeled `age_group = "Junior"` could never match ANY buyer's derived age group, for any gender. These teams were invisible in the dropdown, full stop. Fixed per direction from Jarrad: for **dual-product** (mens/womens) clubs, player gender is inferred automatically from the Shopify product being bought (no new question needed) — buying a womens jersey searches Female + Mixed teams only, mens searches Male + Mixed only. For **single/unisex-product** clubs, there's no such signal, so the widget now asks an explicit "Player's Gender" question. Either way, the resolved gender widens `filteredTeams` to also include raw-label merge-bucket siblings (so a 13yo girl sees "Junior" alongside/instead of "U14") and narrows it to exclude opposite-gender-only teams (Mixed/unset-gender teams always shown, to avoid hiding real data when gender isn't populated).

---

### 2e. Allocation Layers (agreed 2026-10-08)

The widget works down these layers and only moves to the next when the previous one leaves **no number in the buyer's size**:

1. **Layer 1 — Strict (default for everyone not confirmed by name lookup).** The ±1 birth-year window (Section 3) **always** applies, whatever team the buyer selects. A team the buyer merely *picks from the dropdown* is unverified, so it can only **add** protection: anyone holding the number under the picked team code (in `division_code`, `team_name` or `team_id`; combined codes such as `10BC3/4` also match `10BC3` and `10BC4`) is also blocked. It never replaces or relaxes the birth-year check. (`enforceYobWindow` + `selectedTeamCode` in `allocation.ts`.) The birth year used is whatever the buyer typed — a wrong year entered by a parent is not something the system can detect.
2. **Layer 2 — Plan B.** A **returning player confirmed by name lookup ("Did you mean…?") with a known team** gets the relaxation in 2c: only same-team numbers are hard-blocked. Unchanged.
3. **Layer 3 — Last resort (team only).** Only if Layers 1–2 leave no number in the size: go by team alone, dropping the birth-year window. The team is the one found by name lookup and/or the one the buyer picked. Before 2026-10-08 this fallback existed (added 2026-09-04 for Celtics when sizes ran short) but was undocumented and ran without identity confirmation. Business decision (Jarrad, 2026-10-08): keep it, but strictly as the last layer after birth year has been exhausted.

**Stored teams can only add protection, never remove it.** Team data goes stale between seasons (we hold last season's allocations while buyers enter next season's) and mixes two sources — BC team names (SHAMROCKS, CLOVERS…) and the club's own registration labels (e.g. BOSTON, CRUSHERS) — so a stored team must never be the reason a number is *allowed* when a birth-year check would block it, except in Layer 3 (explicitly the last resort) and Plan B (confirmed identity).

**Known limitation (mostly closed 2026-10-15):** a purchase made as "new player" is stored on a separate record with a number but no BC team, while BC holds that player's registration. Since 2026-10-15 the next BC import links the two (Section 13, website buyers), so the gap lasts only until the next report. A returning player who ticks "new to club" by mistake still ends up with two records.

**Plan B fix (2026-10-14):** a confirmed returning player who *also* picked their team from the dropdown used to lose all same-team blocking at Seahawks clubs. The widget swapped the dropdown pick into `teamName`, and Seahawks records hold the team in `division_code` with `team_name` NULL, so the `(division_code, team_name)` teammate match found nobody (e.g. Callum Honeycombe picking 18B.1 → teammate Noah Turner's #30 dropped to a soft warning). Now: Plan B keeps the looked-up team; the dropdown pick is passed as `selectedTeamCode` (additive, same as Layer 1); and a division-only team (`teamName` null) matches teammates in any field (`division_code`, `team_name`, `team_id`), so widget purchases stored under `team_name` are teammates too.

---

### 2f. North Gold Coast Rules (agreed 2026-10-14, NGC competition only)

Apply **only** to clubs with a team in a competition where `competitions.ngc_clash_rules = true` (set for "North Gold Coast Seahawks Domestic Competition"). The widget (anon) asks via the `club_uses_ngc_clash_rules(club_id)` RPC; `getNgcContext()` in `allocation.ts`. The buyer's gender comes from the widget's gender question or the mens/womens product (`buyerGender`). Admin pages don't pass a gender, so they keep the standard rules.

Why: Seahawks girls' age-group teams stop at U14 (U10G/U12G/U14G only). Super League Girls (SLG, DIV 1–4) is the competition for every older girl, graded by playing level, not age: girls who also play U12G/U14G appear in DIV 1, 2 and 3 (BC exports Summer 2025/26 + Winter 2026, 275 SLG girls, 32 also in U12G/U14G). So an SLG team can mix a 12-year-old and an adult, and BC gives no birth years, so a birth-year window cannot tell who might be a teammate.

1. **SLG number pool.** For a girl buyer who (a) picks an SLG team, (b) is looked up as an SLG player (Plan B), or (c) is 12 or older and picks no team ("I don't know"), every number held by any SLG player at the club is blocked: all SLG teams, players kept from last season, and live SLG reservations. At Wolves every girl 12+ is SLG (no U14 girls' team). Safe while a club's SLG stays well under 99 numbers (Wolves 2026: 18 girls a season + 4 kept = 22 girls on 20 numbers). Check before a big SLG club goes live (Pelicans has 6 SLG teams).
2. **Normal ±1 birth-year check stays on top (not ±3).** The pool already covers every SLG girl whatever her age; a wider window would only take numbers from younger U10/U12 girls who aren't her teammates.
3. **Boys' teams never block girls and girls' teams never block boys.** A holder whose team (looked up in `teams` by `division_code`/`team_name`/`team_id`; SLG = Female) is single-gender and not the buyer's gender is skipped in the birth-year window, reservations, and adjacent-age scoring. **Mixed** teams, and holders with **no team on record** (widget buyers who chose "I don't know"), still block everyone.
4. **Importer:** SLG players in an NGC import are estimated as aged 12+ (`estimated_yob_max = year − 12`, was 18+). Existing NGC SLG players were updated 2026-10-14 (213 rows, 10 clubs).

Edge: a club in NGC **and** another competition (King's) gets the rules for all its teams. Not a client.

**SLG-only product (2026-12-03, Wolves' SLG women's jersey `15518697226539`):** `shopify_product_club_map.only_age_group = 'SLG'` on that one product. The widget lists only the club's SLG teams (plus "I don't know") for it. Every buyer is checked against the SLG pool, even a girl under 12 who picks "I don't know" (`productAgeGroup` passed to `smartCheckNumber`/`suggestNumbersForClubRanked`). The birth-year check stays on top. Null on every other product, so nothing else changed. Test: `scripts/test-ngc-rules.ts`.

Tested by `scripts/test-ngc-rules.ts` (read-only, live Wolves data).

---

## 3. Age Group Clash Windows

**Ages count from the season year, not the calendar year (2026-10-21).** Basketball Queensland ages players by the season's registration year, which BC prints on every report row: Summer 2026/27 players are "2027 BQ Player", so a 2013-born turns 14 in 2027 and plays **U16**; Winter 2026 was "2026 BQ Player". Counting from the calendar year put every odd-year-born player one age group too young all summer (Celtics, Oct 2026: Oscar Wen, born 2013, plays 16BC4 but the widget showed only U14 teams). How it works:
- The BC importer reads the year from the report (`seasonAgeYear`: "Linked Membership Product"; if that column is missing, a report whose last game is October–December counts from next year) and saves it on the competition (`competitions.age_year`, only ever moves forward). It also uses it for each player's estimated birth years.
- A club's season year is the newest `age_year` among its teams' competitions (`widget_season_year`, readable by the widget; `clubSeasonYear` in `allocation.ts`, cached). Clubs with no BC teams (pre-order clubs) keep the calendar year.
- The widget's age group, the team dropdown, the clash windows below, the mixed-team (cross-pool) check and `reserve_jersey`'s mixed check all use it, and so do the admin Stock Planner and the new-uniform pre-order number plan (stock planned now is worn under this season's age groups). `smartCheckNumber` / `suggestNumbersForClubRanked` look it up themselves when a caller (e.g. the admin Allocation page) doesn't pass one.
- Estimated birth years are absolute, so records from earlier seasons stay right as long as each import used its own season's year. Fixed 2026-10-21: the 15 Oct North Gold Coast import (Summer 2026/27) had used 2026 — its 1,844 players' estimates were moved one year younger (= recomputed with 2027).
- The team dropdown lists the player's age group **and the one above**: players can play up one group, and between seasons the next season's group is one up until a new report moves the year on.

| Player Age (season year − YOB) | Division | Clash Window |
|---|---|---|
| ≤ 7 | U8 | Anyone aged ≤ 7 at this club |
| 8–9 **and U8 exists at club** | U10 | ±1 year (ages 7–10) |
| ≤ 9 **and no U8 at club** | U10 | Anyone aged ≤ 9 at this club |
| 10–11 | U12 | ±1 year (ages 9–12) |
| 12–13 | U14 | ±1 year |
| 14–15 | U16 | ±1 year |
| 16–17 | U18 | ±1 year |
| ≥ 18 | Open/Seniors | Anyone aged ≥ 18 at this club |
| 12–15 | Junior (girls only) | Anyone aged 12–15 at this club — Gold Coast girls-only division merging U14 + U16 |
| ≥ 16 | Open Girls (girls only) | Anyone aged ≥ 16 at this club — Gold Coast girls division merging U18 + Open/Seniors |

**U8 detection is per-club** — not per-competition:
```sql
SELECT EXISTS (
  SELECT 1 FROM teams
  WHERE club_id_uuid = p_club_id AND age_group = 'U8'
)
```

**Junior age group** — confirmed with Gold Coast Basketball (2026-06-22): a girls-only division merging U14 + U16, i.e. ages 12–15. **Open Girls** — confirmed same date: a girls-only division merging U18 + Open/Seniors, i.e. ages 16 and up.

**U20 (BC-imported players)** — Hoop2Hoop rule (2026-10-13): estimated YOB = born `current_year − 17` or earlier (2009 or older in 2026), i.e. `estimated_yob_min = year − 99`, `estimated_yob_max = year − 17`. Same rule in the importer (`estimateYobRange`) and the clash fallback (`estimateYobFromAgeGroup`). Before this, U20 had no estimate, and a player with no YOB data at all is conservatively treated as clashing with **every** buyer — so U20 numbers were blocked club-wide. Now they clash with U18 and adult buyers only.

**SLG at North Gold Coast** — no age limit; handled by team pool, not age (Section 2f). The SLG note below (18+) applies outside NGC only.

**SLG (Super League Girls)** — a separate age group in the Gold Coast competition, female-only, for elite girls. Treat as a single-gender pool; no cross-pool check.

---

## 4. Playing Up an Age Group

- A player can be granted permission to play in a **higher age group** than their YOB dictates
- When playing up, the clash check must run in **both**:
  - Their **usual age group** (derived from YOB)
  - The **higher age group** they are playing up into
- Suggested numbers must be safe in **both** windows simultaneously
- This is triggered by a "playing up" checkbox in the widget (player/parent self-declares)
- **NOT yet implemented in code** — marked as pending (Section 12)

---

## 5. Active vs. Released Players

- **Rule (changed 2026-10-15, Jarrad): released after two seasons (~12 months) missing from the club's BC reports.** Seahawks and Gold Coast each run two seasons a year.
- `bc_last_seen_at` (date) = the last game in the BC report the player last appeared in; the importer sets it on every player in the file.
- A player is **active** if:
  - `bc_last_seen_at >= (the club's newest bc_last_seen_at) − 12 months`, OR
  - `bc_last_seen_at IS NULL` — never in a BC report (e.g. shop-only buyer); treat as **active conservatively**
- Measured from the **club's newest report, not today**: if a club's reports stop being imported, nobody is released (no data ≠ inactive). Per club, across competitions (King's spans two — not a client).
- One helper: `activePlayersFilter()` / `activeCutoff()` in `allocation.ts`; Number Report and the Stock Planner number plan use `activeCutoff()` too.
- Active players' numbers are **included** in clash checking; released players' numbers re-enter the available pool
- Before 2026-10-15 this was `bc_last_seen_season >= current_year − 2` (calendar years — a player last seen in 2026 stayed blocked until 1 Jan 2029). Existing BC players were backfilled as last seen 30 June 2026 (all were imported mid-2026). Test: `scripts/test-release-rule.ts`.
- Jerseys are **not** season-refresh items — players carry their jersey across seasons until released (inactive)

---

## 6. Pending Reservations

- A number in a pending reservation (30-minute checkout window) is **blocked the same as a confirmed allocation**
- Two players cannot reserve the same number simultaneously
- Reservation expiry runs automatically; expired reservations re-release the number
- The widget sees live holds only through `widget_reservation_holds` (no buyer names) and can't read or write `pending_allocations` itself; reservations are made only by `reserve_jersey`, which caps a hold at 30 minutes (2026-10-18, CLAUDE.md rule 19)
- **A hold is for ONE size (2026-11-16).** If the size on the shop page changes before Add to Cart, the hold is dropped: Add to Cart locks again, the jersey goes straight back on sale (`release_reservation`; a made-to-order placeholder is deleted), and the customer is asked to pick a number in the new size. Once the item is in the cart it is left alone, because that cart line already has the right size. If an order still arrives in another size, the order webhook gives the player the same number in the size bought, if one is free ("SIZE CORRECTED #n" on the Shopify order). If none is free, it flags the order ("SIZE MISMATCH #n") for a person to choose a number. Why: Wolves order H2H2413715 reserved 5XS #10, then switched to 4XS and bought a 4XS "#10" that didn't exist. CLAUDE.md rule 24.
- Expired made-to-order holds delete their placeholder; only real held stock (`Allocated`) goes back to `Available` (before 2026-11-16, an expired made-to-order hold would have turned its placeholder into stock that doesn't exist).

---

## 7. YOB Data and Priority Order

BC CSV files do **not** include YOB. The system uses the following priority order for clash checking:

1. **Exact `year_of_birth`** — set when a player completes a widget purchase and enters their YOB. Most reliable.
2. **`estimated_yob_min` / `estimated_yob_max`** — set at BC import from age_group + season year. A range.
   - e.g., U12 imported in 2026 → yob_min = 2013 (age 13), yob_max = 2014 (age 12)
   - yob_min = the older (smaller year) bound; yob_max = the younger (larger year) bound
3. **Derived from `age_group` at query time** — least accurate, used if neither of the above is available
4. **Conservative default** — if no YOB data at all, treat as a potential clash (safe over sorry)

YOB values shift each season as players age — never hardcode year ranges. Always derive from `current_year − YOB`.

---

## 8. Widget Flow (What It Must Do)

1. Player selects club (inferred from Shopify product), size (jersey size), and enters YOB
2. System calculates age: `current_year − YOB`
3. System determines clash window from age group table (Section 3)
4. Optional: player checks "playing up" → also apply clash check for the next age group up
5. Query all **active** number holders at this club (Section 5)
6. Filter out numbers where any active holder's YOB falls within the clash window
7. Filter out numbers with no physical stock in the requested size
8. Present **only non-clashing, in-stock numbers** to the player

**Critical**: Numbers that would clash must **never be presented** — not rejected after selection.

9. Player selects a number → system reserves it (30-min pending allocation, Section 6)
10. Player checks out via Shopify → webhook fires → allocation confirmed

---

## 9. Physical Stock

- Completely separate concern from clash checking — **both** must pass
- Stock is tracked per number, per size, per club
- Multiple players CAN hold the same number (if age groups allow it) — each holds a physical jersey
- **Written-off jerseys do NOT return to available stock** — the jersey is gone (in a wardrobe, sold, lost)
- Inventory statuses should be consistent case (all lowercase or all uppercase — do not mix)

---

## 10. Multiple Jerseys Per Player

- A player may hold **multiple jersey numbers simultaneously**, e.g.:
  - Playing a borrowed team appearance with a different number
  - Split household — one jersey at each parent's home
- **All of a player's active numbers count** when other players in the same YOB window check for clashes
- A player attempting to buy a number they **already hold** is **flat blocked**
  - No self-purchase of duplicates — the complexity/risk outweighs the edge case benefit

---

## 11. Mixed Gender Cross-Pool Check

### Source of Truth
- The **`teams.gender` column** is the authoritative source — populated at BC import time from the BC CSV
- The BC CSV clearly labels each team/division as "Boys", "Girls", or "Mixed" in a dedicated column
- Both Gold Coast Basketball and Seahawks CSVs use this format
- `competition_age_groups` table = **manual override only** (for edge cases where BC data is wrong or ambiguous)

### When Cross-Pool Check Applies
Both conditions must be true:
1. The player's age group has at least one `Mixed` team at their club (`teams.gender = 'Mixed'`)
2. The club has **both** a mens product AND a womens product configured in `shopify_product_club_map`

If either condition is false → no cross-pool check (treat as single-gender pool).

### What Cross-Pool Means
- **Single-gender division** (Male only OR Female only): clash check within that gender pool only
- **Mixed division**: jersey number must be unique across **both** the mens and womens pools

### Known Gender Data (Gold Coast Basketball)
| Age Group | Detected Genders | Cross-pool? |
|---|---|---|
| U10 | Mixed (18 teams) + Female (4 teams) | Yes — has Mixed |
| U12 | Male (32 teams) + Female (10 teams) | No — no Mixed teams |
| U14 | Male only (50 teams) | No |
| U16 | Male only (48 teams) | No |
| U18 | Male only (37 teams) | No |
| Junior | Female only (26 teams) | No |
| SLG | Female only (9 teams) | No |

---

## 12. Returning Player Name Lookup

- Player enters first name + last name + selects club in the widget
- System searches `players` for a match at that club, inside the database (`widget_lookup_player`; the public key can't read names, CLAUDE.md rule 20). Names are compared ignoring capitals, spaces, hyphens, apostrophes and accents, never as a pattern
- **Important**: BC-imported players have `year_of_birth = NULL` (BC CSV has no YOB)
  - An **exact name** match is never filtered by birth year — it would miss BC-imported players. Every exact match is returned (several → the buyer picks)
  - Otherwise (agreed 2026-10-19, typos and name variants): ONE player whose surname matches, or one part of a double surname ("Smith" finds Smith-Williams), and whose birth year fits — their exact `year_of_birth`, else `estimated_yob_min/max` allowing one age group of playing up (the importer's website-buyer rule). The closest first name wins: same first 3 letters, then same first letter ("Mike" finds Michael), then any; then exact birth year, birth year inside the range, age group. A birth year that doesn't fit gives no suggestion; the buyer continues with birth-year protection
  - `reserve_jersey` keeps the confirmed profile only if the same rules match the typed name
- If found: show "Did you mean [First Last]?" confirmation prompt
- If confirmed: use the player's known team membership for Plan B (Section 2c)
- If player holds an existing jersey: offer choice — keep existing number vs. buy a new one
- Keeping existing number: system verifies it is still in stock / producible (don't re-allocate; flag if jersey is written off)
- **Second jersey, same number (spare/replacement)**: a returning player can buy an additional physical jersey under their own current number (e.g. a spare kept at another parent's house). **Bug fixed 2026-06-22**: clash checks had no self-exclusion — a player's own existing jersey record was flagged as a "same-team clash" against themselves, blocking this entirely. Fixed via `excludePlayerId` (the confirmed `playerId` from `lookupPlayerByName`) threaded through `smartCheckNumber`/`suggestNumbersForClubRanked`.
- **Second jersey, different team/age group (playing up)**: a returning player playing up needs a second jersey for the higher team, with its own number. **Bug fixed 2026-06-22**: the team dropdown filtered by the player's raw YOB-derived age group, not the playing-up-adjusted one, so the higher team was never selectable; and Plan B's matched team (their primary/lower team) was incorrectly used instead of the dropdown-selected higher team for clash checking. Both fixed in `JerseyWidget.tsx`.
- **Critical data-integrity bug fixed 2026-06-22**: `api/shopify/orders-create.ts` matched the existing player record to update purely by `(club_id, first_name, last_name, year_of_birth)` — no team disambiguation. For a player with two team memberships (e.g. playing up, or any organically multi-team BC-imported player), confirming the SECOND purchase would silently overwrite the FIRST team's `final_shirt`, corrupting their original jersey record. Fixed: now resolves the purchase's team via `pending_allocations.team_id` → `teams.name`/`age_group`, matches the existing row by team too, and **inserts a new row** (rather than updating an unrelated team's row) when no row exists yet for that specific team.
- **Purchase updates the confirmed profile (2026-10-15)**: the order webhook found a returning player's record by name + birth year, but BC records have no birth year, so it never found them and created a second record; the BC record kept the old number blocked (Celtics: 15 doubles, e.g. Eagleton Liao bought #2 while his BC record still held #22). Now the widget passes the profile confirmed at "Did you mean…?" (and the made-to-order re-order lookup) to `reserve_jersey` (`p_player_id`, kept only if it is that club's player and shares a first or last name with the entry) → `pending_allocations.player_id`, and the webhook updates that profile (number, and birth year if missing) — unless the buyer keeps their current jersey and buys a *different* number (second jersey, e.g. playing up), which still gets its own record for that team (`purchaseUpdatesOwnProfile`). The 7 true Celtics doubles (answered "only jersey", or a spare of the same number) were merged; the 7 who answered "keeping #X" and bought a different number keep both records by design (Section 10). Test: `scripts/test-own-profile.ts`.
- **Wrong jersey written off — fixed 2026-10-14**: when a returning player says "this will be my only jersey", the order webhook writes off `previous_inventory_id`, which `lookupPlayerByName` supplies. It used to pick **any** Allocated stock jersey at the club with that number, so another child's jersey was marked Written Off while they were still wearing it (Celtics: Harrison Cleary → Cooper Mulheron's #75 L; Frankie Hunter → Marisha Tasarz's #88 size 12, while Frankie's own #88 stayed Allocated; Wolves was exposed via Storm Hunt #80 vs Lucas James's #80). Profiles and clash protection were never affected; only stock records. Now it uses only the player's own jersey: the player link (`allocated_player_id`), else their own purchase of that number (name + YOB when known; skipped if the jersey was reserved/bought again since). A number that never came from our stock (BC singlet) gives `null`, so nothing is written off. The three Celtics records were corrected. Test: `scripts/test-previous-jersey.ts`.

### 12b. Pre-allocated "Find My Record" lookup (rule changed 2026-11-17, extended 2026-11-18)

`api/preorder/lookup-preallocated.ts` finds a player's club-assigned record (`preorder_requests`) for pre-allocated clubs (Gold Coast Rep, Logan Thunder Rep, the test club). It follows the same rule as §12: **a record is only shown if the typed name fits it.** Names are compared ignoring capitals, spaces, hyphens, apostrophes and accents.

- **Same first name and surname**: every such record (up to 3), whatever birth year was typed. Two records for one player (e.g. bundle + singlet): the one already claimed by this product comes first.
- **Otherwise ONE record** (the best fit), and only if one of these holds:
  - **Near-exact (2026-11-18, Jarrad): one name exactly right and the other one slip away** (Tessa Wrenfeld or Tesa Wrenfield for Tessa Wrenfield), **whatever birth year was typed.** A typo and a wrong year can both happen, and a name that is right apart from one letter is as specific as the whole name. A slip is a missing, extra or wrong letter, or two neighbouring letters swapped, and only counts in longer names (a surname of 4+ letters that scores 40+ on edit distance, i.e. 5+ letters in practice; the same for first names of 3+ letters). A slip in a double surname counts even if a whole word of it is also shared ("Van eden" for "Van Eeden"). Mia/Max, Hall/Hill and Zoy/Zoe are not slips;
  - the surname is the same, or shares a whole word of 3+ letters with a double surname ("Kerrison" finds "Manuel Kerrison"), **and** the record's birth year is the typed one (any first name: Jem for Jemma);
  - the first name is close (same first 3 letters, or one slip) **and** the surname is the same or one slip away (4+ letters), **and** the birth year is the typed one, or there is no birth year on the record (or none typed) to compare (so two slips at once need the right year);
  - **Swapped names (2026-11-18, Jarrad: "that has happened")**: the typed first name is the record's surname and the typed surname is its first name (the club listed them the wrong way round, or they went into the wrong boxes), **and** the birth year is the typed one, or there is none on the record (or none typed) to compare. It ranks last: an exact match always wins.
- **A birth year on its own never shows a record, and neither does a first name on its own.** Prefix/fragment matching is gone: typing "a", "Te" or a piece of a surname shows nobody.
- **Bug found 2026-11-17 (Gold Coast Rep U14 launch):** the old scoring added 30 points for an exact birth year (10 within a year) against a threshold of 40, so any typed name plus a birth year listed up to three other children of that year with their full names and numbers. Replayed against the real U14 roster, all 3,898 searches for names that are not on the list showed three children each; now none do. A real surname with an unrelated first name showed up to three children, now at most one, and only if the birth year fits. Searches for real players (exact, wrong year, UPPERCASE/extra spaces, one letter dropped or two swapped in the surname, first-name slips, nickname, initial) still find them. (Changed 2026-11-18: one slip combined with a wrong birth year is now matched, see near-exact above; two slips at once with a wrong birth year, swapped names with a wrong birth year, a nickname or initial with a wrong birth year, and slips in names shorter than 5 letters are still deliberately not matched.)
- Unchanged: filters by season, product type (boys never appear on the girls' product), the open age-group window (`restrict_to_window_age_group`) and status (`unmatched` rows never appear); `require_yob` still makes the birth year mandatory for clubs that opt in. Test: `scripts/test-preallocated-lookup.ts`.
- **Wrong-page pointer (2026-11-18)**: a search for a boy's exact name on the girls' page (size G6) said "We couldn't find a match" and was read as a spelling problem; the record was simply on the other product's list. Now, when this product's list has nobody for the typed name but the club's other list does, the answer carries `otherProductType` (`"mens"` or `"womens"`) and the widget says "That name is on the boys' list. You're on the girls' jersey page, which only has girls' names. Please order from the boys' jersey page instead", with a small "I still want to order this jersey — the club will confirm my number" link into the usual fallback (a girl listed on the boys' list can still be ordered). The pointer fires only when **both names fit** (exact, near-exact, swapped, or a close first name + surname with the birth year), never on "same surname + birth year with any first name", so a sibling or twin on the other list never makes it say "that name is on the other list". It carries nothing else from the other list (no name, number or id), only for products typed mens/womens, and uses the same season, age-group window and status filters (`unmatched` rows and other age groups never trigger it). The words are boys'/girls' (every pre-allocated club is a junior rep program).
- **Replay 2026-11-18 on the real Gold Coast Rep U14 roster (30 girls, 51 boys):** 5,801 searches for names that are on neither list showed nobody and fired no pointer (same as before). Real players typed with one letter dropped, or two neighbouring letters swapped, in the surname (52/52, 43/43) or first name (56/56) **and the wrong birth year** are now found (before: 0, 0, 1); names typed the wrong way round with the right year 81/81 (before 0). A boy's exact name on the girls' page points to the boys' list in 50 of 51 cases and a girl's on the boys' page in 29 of 30; the exceptions are one boy/girl pair of twins (same surname and birth year), where the page shows the other twin's same-surname record as before.

---

## 13. Import Process (BC CSV)

- All clubs in the BC report are imported regardless of `is_client` status
- `is_client` flag on `clubs` table controls whether the widget activates for a club
- Non-client clubs have data stored; widget is inactive. Activating = flipping `is_client = true`
- Importer parses per team:
  - `age_group` — e.g., "U10", "U12", "Junior"
  - `gender` — "Boys", "Girls", "Mixed" (from BC CSV column C or D)
  - `competition_id` — set from selected competition in the Importer UI
  - one team row per team (`buildTeamList`, 2026-10-21): `name` = division code (what clash checks match on), `team_name` = the team within it, so the widget dropdown lists "14BC5 Boston" and "14BC5 Crushers" separately while clashes still treat the whole division as one team. Each import replaces the club's teams for that competition.
- Importer estimates YOB range and stores `estimated_yob_min` / `estimated_yob_max` on each player
- `bc_last_seen_at` is set to the report's last game date (latest `Start Time`) on every player seen in that run (also `bc_last_seen_season` = import year, informational only)
- Club name normalisation handles known aliases: VARSITY → Varsity, COPPERHEADS → Varsity, king's → King's, LAGs → Lindisfarne (BC's name for Lindisfarne Anglican Grammar School from Summer 2026/27, e.g. "18BC3 LAGs Kings"; 21 of LAGs' 31 players in the Oct 2026 report were Lindisfarne players — confirmed by Jarrad 2026-10-21)
- **BC ID columns (2026-06-22)**: the CSV's `Player Id` column (stored as `bc_player_id`, used as the upsert conflict key — one row per team registration) is **not** reliably stable across a player's separate team registrations. The CSV's `User ID` column **is** stable across teams for the same person — confirmed by direct analysis of real export data (e.g. "Annabel Ashton": same `User ID` on both her LEPRECHAUNS and SHAMROCKS rows, but a different `Player Id` for each). `User ID` is now also captured, into `bc_user_id`, purely for linking/display purposes — it is NOT an upsert key, since multi-team players are intentionally represented as separate rows (one per team).
- **Season-to-season Merge matches by User ID (2026-10-13)**: BC issues a brand-new `Player Id` for every registration **every season** (confirmed on Seahawks exports: Summer 2025/26 vs Winter 2026 share 0 Player Ids but 74 of 94 Wolves User IDs). Matching on Player Id alone turned every returning player into a duplicate each season. Merge now runs `planReturningPlayers` (`src/services/bcImport.ts`): a registration whose Player Id isn't already in the DB is paired with the same person's existing record at the same club (same `bc_user_id`) — same team first, then same age group, then any — and that record is updated in place (new Player Id written onto it, `players.id` preserved so purchase/allocation links survive). Multi-team players still get one row per team.
  - If BC has **no shirt number** this season for a matched player, the existing `final_shirt` is kept (registered-but-not-played ≠ jersey handed back).
  - **Number rules for anyone already on record (2026-10-15, `resolveImportedShirt`)** — applied to User ID matches *and* same-season re-imports (Player Id already on record; before this they were overwritten with BC's number, blank included, so a re-import of the same season wiped numbers of players who hadn't played):
    - a BC **#0** does not replace a different number we hold (#0 is often the scorer's "not entered": in the Oct 2026 Seahawks grading export it was the most common number, 6 teams had two players on #0, and new players were ~5× likelier than returning ones to show #0). A #0 is stored when we hold no number.
    - a **number we sold the player** in the last 12 months is never replaced (`soldNumberCheck`, 2026-10-21): a website purchase (`pending_allocations` purchased) or a pre-order number (`preorder_requests.assigned_number`), matched on the profile id the sale recorded, otherwise club + name + number. BC lags behind sales — grading games played before the jersey arrived, spare or borrowed singlets (Wolves Oct 2026: Jhye Farrell bought #17, BC showed #7; Celtics GC Oct 2026: 17 kids, e.g. Nate Beecham bought #82, BC showed #41). The import summary lists each one ("check with the club"). Replaces the earlier "bought after the report's last game" rule (Jarrad: keep our record).
    - numbers outside **0–99** count as no number (scorer typos, e.g. #299).
  - A person who IS in the import but now on fewer teams has their extra old records **soft-deleted** (`deleted_at`).
  - **Website buyers (2026-10-15, `linkWebsiteBuyers`)**: a profile created by a website purchase has no BC IDs. A registration that matched nobody by User ID / Player Id is linked to such a profile when it's the same club and same name (case/punctuation-insensitive), and the profile's birth year fits the team's age group or is up to one age group younger (playing up). Only unambiguous one-to-one pairs are linked; the import summary lists them. A kid with **several website profiles** (Celtics: the club's own team list loaded 4 Sep without numbers, plus their purchase — "Jos Fitzgibbon, 14BC8, no number" + "Jos Fitzgibbon, #86") is linked to the profile with the number — with two numbers (two jerseys), the one BC also shows (Cooper Mulheron #75 + #1, BC #75) — and the numberless copies are **retired** (soft-deleted) unless a sale, stock jersey or pre-order points at them (2026-10-21, Jarrad). A copy is only retired when no other registration in the import could be that kid. On the 21 Oct GC report this joined 19 more Celtics kids and retired 17 team-list copies. The linked profile is updated in place, and the number rules above keep a number we sold.
  - A person **absent** from the import is never touched — club decision (Wolves, 2026-10-13): a player may sit a season out and come back expecting to keep their singlet, so their number stays blocked until the normal inactivity rule (Section 5) releases it.
  - Records with no `bc_user_id` (imported before User ID capture) can't be matched — backfill `bc_user_id` from that season's CSV (Player Id → User ID) before the next season's Merge, otherwise they duplicate as before. All 12 Seahawks clubs were backfilled 2026-10-13 (every Seahawks player now has a `bc_user_id`); Wolves also has Winter 2026 data, the other 11 still hold Summer 2025/26 data.
  - The Seahawks file named "Seahawks Winter Jun 19 2026.csv" actually contains Summer 2025/26 games (Oct 2025–Mar 2026) — check the Start Time range of an export, not its filename.

### Club name structure differences
- **Gold Coast**: division embedded in team name (e.g., "JGC1 Celtics Leprechauns")
- **Seahawks**: Club + AgeGroup + Gender + TeamId (e.g., "Clippers 14B.2" = Clippers, U14 Boys, team #2); grading rounds may create temporary duplicate team names — treat as same team

---

## 14. Shopify / Product Mapping

- Each Shopify product is mapped to a club via `shopify_product_club_map` (`product_type`/`gender` columns support mens+womens dual products per club)
- Widget activates only for Shopify products tagged `h2h-jersey-allocation`
- Shopify buy-buttons.liquid theme snippet (not in repo) sends "Jersey Number" and "Reservation ID" line-item properties at checkout
- **Dual product support (2026-06-22)**: `shopify_product_club_map.product_type` was already in the DB/RPC layer but never threaded through the TS code. Now wired: `JerseyWidget.tsx` resolves `product_type` from the mapping row for the detected `productId` (or from the demo `gender` prop in `WidgetDemo`/demoMode) and passes it through `smartCheckNumber`/`suggestNumbersForClubRanked`/`reserveNumberForPurchase`/`lookupPlayerByName`, so stock and reservations are correctly scoped to the mens or womens inventory pool. No liquid snippet change is needed — the existing `productId` postMessage already disambiguates which product (and therefore which pool) is in play via the mapping table lookup. `reserve_jersey`'s cross-product Mixed-pool block (for clubs with a genuinely Mixed-gender age group) was also fixed to check `teams.gender` directly using the real age-group windows, not just the manual `competition_age_groups` override with a naive `'U' || age` label. Verified end-to-end against a persistent "Hoop2Hoop Test Club" (`scripts/test-dual-product.ts`).
- **Admin-side dual product gaps fixed 2026-06-22**: `api/shopify-sync.ts` computed ONE combined available-count per size across ALL product types and pushed that same combined number to every mapped Shopify product — a club with mens+womens products would have had both products' Shopify stock levels set to the mens+womens TOTAL, not their own pool. Fixed to count per `product_type` and sync each product against only its own pool. Separately, the admin **Bulk Stock Upload** page had no `product_type` concept at all — `club_sizes` loading, stock display, and every inventory insert/rename always operated on `product_type = 'default'` only, so there was no way to actually stock a womens (or mens) pool through the admin UI. Fixed by adding a Product Type selector that's populated from `shopify_product_club_map` for the selected club, threaded through all the size/stock queries and writes.
- First real (non-synthetic) dual-product setup: Hoop2Hoop Test Club's womens singlet, Shopify product id `10431328485675`, sizes G6/G8/G10/G12/10/12/14/16/18/20/22.
- **`product_type` is NOT inherently a gender field — "legacy" pool added 2026-06-23**: `product_type` actually means "which stock pool" and only `mens`/`womens` carry gender semantics; any other value is treated as unisex by the widget (the gender prompt condition checks `!== "mens" && !== "womens"`, not `=== "default"`). This was needed for **Warriors**, who sell from TWO separate unisex products — their own current-supplier stock (`product_type = "default"`) and a leftover old-supplier product (`product_type = "legacy"`) — each with completely different size labels. Same-team clash detection is unaffected either way: it's based on `players`/team identity, never on `product_type`, so a number bought from either pool still correctly clashes against the same team's other purchases. All five `product_type` CHECK constraints (`inventory`, `allocations`, `pending_allocations`, `club_sizes`, `shopify_product_club_map`) were widened to allow `legacy` alongside `default`/`mens`/`womens`. Add further labels the same way if another club needs a third pool.

---

## 14b. Stock Planner — New-Uniform Pre-Order → Stock Roll-Out (Blades, added 2026-09-21)

Applies **only** to clubs with `clubs.widget_config.new_uniform_stock_plan = true` (currently Blades). Other pre-order clubs order an existing design with players who already have numbers, so they don't use it.

- The Stock Planner's "Pre-order Demand & Stock Numbers" section (`PreorderNumberPlan.tsx`, logic in `stockNumberPlan.ts`) reads `preorder_requests` (status `allocated`/`locked`, plus past `orders`) for demand by **size × birth year**.
- For each birth year it blocks every number worn within that cohort's clash window (Section 3, ±1 year — same `getClashYobWindow` / `yobOverlapsWindow` the widget uses). Holders = active non-deleted `players.final_shirt` + pre-order assigned numbers. Girls-only `Junior`/`Open Girls` rows are ignored (boys-only jersey). Released players (Section 5) are ignored.
- Stock numbers per size are chosen from numbers free for the birth years that make up ~80% of that size's demand, preferring numbers not already picked for another size. Numbers free for most but not all of a size's buyers are flagged `*`.
- "Spare Jersey order" pre-order rows (club spares) are excluded from demand and treated as stock already on order (their numbers are not re-suggested for the same size).
- Stock quantities are entered by the admin per size (or scaled from the pre-order size mix) — the planner does not decide totals.
- **Replacing old data:** when a club replaces its uniforms and numbers, old BC boys' `players` rows are **soft-deleted** (`deleted_at`), not merged — BC has no YOB, so name matching against new orders is unreliable. Girls' rows keep their existing numbers.
- **Pre-order lock fix:** `finalisePreorders` writes `inventory.product_type` as `mens`/`womens`/`default` only (the DB check constraint rejects anything else, incl. `"unisex"`), and now aborts the request on any insert error instead of marking it `locked` anyway.
- Known gap: the lock step matches BC players by name + exact YOB, so BC rows (no YOB) don't match and a duplicate player row is created. Soft-deleting the old rows is the workaround for Blades.
- **Rolled to stock mode (Blades, 2026-10-19):** the pre-ordered jerseys were delivered and are worn by players, so their 129 `Allocated` inventory rows stay (they are not stock; the widget and the Shopify sync only count `Available`). The 123 player jerseys were linked to their players via `inventory.allocated_player_id` so returns / End allocation can find them; the 6 club spares ("Spare Jersey order") stay `Allocated` and unlinked on purpose (not sellable stock). A 63-jersey warehouse order was then uploaded as `Available` (YXS needed adding to `club_sizes` first — the upload page lists sizes from `club_sizes`, not from existing inventory), Club Manager Order Mode set to Stock, and Shopify synced. Verified live: widget offers only stock numbers, a reservation flips the jersey to `Allocated` and the every-minute expiry job restores it, and 15 real orders landed with Shopify and the database counts matching.

---

## 15. Things Pending / Not Yet Built

| Item | Status |
|---|---|
| Seahawks BC CSV import | ✅ Imported — 232 teams under "North Gold Coast Seahawks Domestic Competition" |
| Plan B (different-team override) | ✅ Implemented — returning player lookup returns `divisionCode`/`teamName`; widget passes to allocation functions |
| Playing-up-an-age-group widget checkbox | ✅ Implemented — "Are you also playing up an age group?" prompt in `JerseyWidget.tsx`, verified live end-to-end 2026-06-23 |
| Dual Shopify product per club (mens + womens) | ✅ Code wired 2026-06-22, verified live end-to-end 2026-06-23 against Hoop2Hoop Test Club's real unisex + womens Shopify products (full reserve → checkout → webhook → player/inventory/orders chain confirmed) |
| Cross-pool check wired into allocation.ts | ✅ Implemented — `isAgeGroupCrossPool` checks `teams.gender = 'Mixed'` (authoritative) and `competition_age_groups` (manual override) |
| Reservation hold time | ✅ 30 min, verified end-to-end 2026-06-22 (Task #35) — see Section 16 |
| Cross-pool clash tests (Task #32) | ✅ Verified end-to-end 2026-06-22 against a synthetic test club — see Section 16 |
| **Map real Shopify products for every live client club** | ⏳ Not started — all 11 real `is_client=true` clubs currently have **zero** `shopify_product_club_map` rows. Use the admin **Product Mapping** page (now fixed 2026-06-23 to set `product_type` alongside `gender`). Confirm per club/product whether unisex-only or unisex+female dual-product, and the real size labels — never assume (see Key Decision #12 in CLAUDE.md). |

---

## 17. Pre-Order System (Planned — Not Yet Built)

> This section documents the agreed design for a pre-order allocation mode. No code has been written. Read this before starting any implementation work on pre-orders.

### What Pre-Order Is (and Isn't)

The existing widget allocates jersey numbers from **physical stock already sitting in the H2H warehouse**. A customer picks a number, it reserves a specific jersey on the shelf, and the webhook confirms the allocation at checkout. The stock must exist before any order is taken.

Pre-order is a **separate mode** for situations where jersey stock does not yet exist and won't be produced until after all the orders are collected — for example, a club launching a new jersey design, or a new club H2H is onboarding for the first time. In pre-order mode:

- Players declare their **number preferences** (first, second, third choice, or "any")
- H2H collects all requests before production begins
- Once the pre-order window closes, numbers are **batch-assigned** using a FCFS-by-payment algorithm
- The assigned numbers inform the production run (which numbers and sizes to make)

Pre-order is **additive** — it does not replace the existing stock-based widget. Both modes coexist. The per-club `is_client` flag already gates the widget; a new per-club `preorder_mode` setting will gate pre-order independently.

---

### When Pre-Order Applies — Two Scenarios

**Scenario A — New jersey design / new club rollout (no prior records):**
The system has BC-imported player records (names, teams, age groups) but **no jersey number history at all** — `final_shirt` is null for everyone. The "I currently wear #X" reclaim tickbox (see below) is the *sole* mechanism to capture what numbers returning players already wear on their old jersey.

**Scenario B — Established club already using the live widget (has records):**
The `players` table already has `final_shirt` values from prior widget purchases. The system can treat those stored numbers as the player's existing claimed number — the reclaim tickbox is still offered but the system can pre-populate it from `final_shirt`.

In both scenarios the algorithm and data model are the same. The only difference is whether `final_shirt` is already populated.

---

### Number Pool and Age-Group Boundaries

Jersey number uniqueness in pre-order is scoped to **age-group pools**, not to individual teams. The pool boundary is the same 2-year age-group window already defined in Section 3 (`getClashYobWindow` / the age-group clash window table).

**Why age-group pools, not single-year cohorts:**
A player born in 2013 and a player born in 2014 can and do play on the same real team (age groups are 2-year bands). Splitting them into separate pools by single birth year would allow number clashes between genuine teammates. The existing 2-year window already captures this correctly.

**Pool capacity:** 99 usable numbers (0–99 excluding 69). A pool is considered "at capacity" when all 99 numbers are claimed within it — see Overflow Handling below.

**Men and women sharing numbers (club setting, added 2026-12-09 for Northside Wizards QSL):** Club Manager → "Men and women can share numbers" (`widget_config.mens_womens_share_numbers`). When on, each age-group pool is split into a men's pool and a women's pool, so a man and a woman can both get #7. Two men, or two women, still can't. The ±1 birth-year check across age groups also applies within the same side only.
- **Which side an order is on:** the product bought (`preorder_requests.product_type`, mens/womens), or the gender if no product was recorded.
- **An order that is neither** (an old row with no product and no gender) still blocks its number for both sides, so nobody ends up sharing with it by accident.
- **Off** (every other club, the default): allocation is exactly as before.

**Age groups independent (club setting, added 2026-12-11 for Logan Thunder Rep):** Club Manager → "Age groups are independent" (`widget_config.age_groups_independent`). By default, besides the same-pool rule above, a number is also blocked across age groups for anyone born within a year of its holder (a U14 born 2013 can't take a number held by a U16 born 2012). When this setting is on, that cross-age-group birth-year check is skipped: each age group is numbered on its own, so a number used in U16 can also be given in U14 or U12. Two players in the same age group (and side, if men and women share) still can't share. Off (every other club): unchanged. Logan's rep squads are separate teams per age group, and its U16 round had already taken numbers for players born 2012–2013, which blocked the oldest U14s' choices.

Logic: `allocateFcfs` in `src/services/preorder.ts`; `runFcfsAllocation` reads both settings. Tests: `scripts/test-fcfs-mens-womens.ts`, `scripts/test-fcfs-age-independent.ts`.

---

### FCFS-by-Payment Algorithm

When the admin closes the pre-order window, the system runs a batch allocation in order of **payment timestamp** (Shopify `created_at` for the order, i.e. the time payment was confirmed).

For each age-group pool at a club, working strictly in payment order:

1. Take the player's **first preference** — if unclaimed in this pool, assign it.
2. If first preference is taken, try **second preference**, then **third preference**.
3. If all stated preferences are taken, assign any **remaining available number** automatically (system picks — no admin intervention needed for the routine case).
4. Players who ticked "any number" (no specific preference) are processed last within each pool and receive whatever is still available.

**Reclaimed existing numbers are processed before preferences:**
Before the FCFS pass runs, all players who ticked "I currently wear #X" have that number tentatively reserved for them. Then FCFS runs on everyone else. If two players claim the same existing number via the reclaim tickbox, the earlier payer keeps it and the later payer is treated as if they had no reclaim (their numbered preferences are used instead).

**No manual step is required** for the routine assignment — the algorithm fully allocates every player. The admin export/import flow (see below) exists for the exception case: reviewing and correcting assignments before production is finalised.

---

### Number Preference Collection (Widget Side)

The pre-order widget asks players for, in addition to the standard fields (name, YOB, size):

- **1st preference number** (required)
- **2nd preference number** (optional)
- **3rd preference number** (optional)
- **"Any number" tickbox** — if ticked, preferences are ignored and the system assigns freely
- **"I currently wear #X" tickbox** — see Reclaim Mechanism below

The widget validates that stated preferences are valid jersey numbers (0–99, not 69) but does **not** do real-time clash checking — it cannot know whether that number will conflict with a later payer. Clash resolution happens in the batch step after the window closes, not at order time. The widget should make this expectation explicit to the customer: "We'll confirm your number after the pre-order window closes."

---

### Returning Player / Reclaim Mechanism

In the live widget, `lookupPlayerByName` checks the `players` table for a player's existing jersey and allows them to "keep" it. This works because the system holds a confirmed `final_shirt` from a prior purchase.

**In a pre-order rollout (Scenario A), there are no prior purchase records.** The reclaim tickbox is the only source of truth:

- Player ticks "I currently wear number X on my old jersey"
- This is taken **on trust** — no verification is possible
- It is recorded on the `preorder_requests` row as `claimed_current_number`
- During batch allocation, claimed numbers get first priority for those players (subject to collision resolution — see FCFS above)
- If a player falsely claims a number that isn't theirs, admin can correct it via the export/import round-trip before production is locked in

In Scenario B (established club), `final_shirt` from the players table is shown to the player as their known current number, and the reclaim tickbox is pre-ticked accordingly. The player can un-tick if they want a different number this season.

---

### Overflow Handling

**Design principle: never hard-cap an order.** If more than 99 players in one age-group pool place pre-orders, the system must not block the 100th order. Basketball is unpredictable — a club can't guarantee exact headcounts — and refusing to take an order creates more operational pain than having two players share a number temporarily.

**When a pool exceeds 99 pre-orders:**
- Accept the order normally and record the request
- Flag the overflow to the admin (email alert or a System Health indicator)
- The excess players (those who did not receive an unshared number after the batch run) appear clearly in the admin export as "overflow — needs resolution"
- Admin resolves by: (a) negotiating with the club (some players may agree to share across different teams, which is allowed per Sections 2a and 2c), (b) adding numbers from a different pool if the player is permitted to play up, or (c) contacting affected players to assign a number manually

The overflow case is expected to be genuinely rare given that a typical team is 8–12 players and an age-group pool can fit 99. It becomes possible only if a single club has 8+ full teams in one age group. Admin is the safety valve — the system surfaces the problem but does not attempt to auto-resolve it.

---

### Admin Workflow

1. **Open pre-order window** — admin sets the club to `preorder_mode = 'open'`. From this point, the pre-order widget is live for that club.
2. **Monitor requests** — admin can view incoming pre-order requests in real time (no allocation yet — just a list of requests).
3. **Close window and run allocation** — admin clicks "Close & Allocate". System runs the FCFS batch and writes assigned numbers to each `preorder_requests` row.
4. **Review and correct** — admin exports to Excel, reviews the assignments, and corrects any overflow or edge cases. Clubs cannot re-submit the spreadsheet with freeform annotations — strict re-import format only (see below).
5. **Import corrections** — admin re-imports the corrected Excel. System validates format strictly and updates assignments.
6. **Lock and produce** — admin marks the pre-order as finalised. The assigned numbers are written back to `players.final_shirt` and `inventory` rows are created, so the records look the same as if the purchases had gone through the live widget.
7. **Optional: reopen for another round** — admin can reopen the pre-order window for late registrations. A new FCFS pass runs over the late requests using the already-assigned numbers as taken, so latecomers fill whatever gaps remain. Multiple rounds are supported.

---

### Excel Export/Import Round-Trip

**Export format (columns we control — never deviate):**

| Column | Notes |
|---|---|
| `request_id` | UUID generated by the system — the re-import key. Never modify. |
| `club_name` | Read-only label (display only). |
| `age_group` | Read-only label. |
| `first_name` | Read-only label. |
| `last_name` | Read-only label. |
| `year_of_birth` | Read-only label. |
| `size` | Read-only label. |
| `pref_1` | Player's stated 1st preference (read-only). |
| `pref_2` | Player's stated 2nd preference (read-only). |
| `pref_3` | Player's stated 3rd preference (read-only). |
| `any_number` | TRUE/FALSE — player's "any" flag (read-only). |
| `claimed_current` | Player's reclaim tickbox value, if set (read-only). |
| `assigned_number` | The system-assigned number. **Admin edits this column only.** |
| `admin_notes` | Free text for internal use — ignored on re-import. |

**Import validation rules (strict — no exceptions):**
- All columns must be present with exact header names (case-sensitive)
- No extra columns, no merged cells, no hidden rows
- `request_id` must match an existing pre-order request exactly — unknown IDs are rejected
- `assigned_number` must be a valid integer 0–99 (excluding 69), or blank (means "leave unchanged")
- Any row that fails validation rejects the **entire import** with a clear error listing which row(s) failed and why
- The `admin_notes` column is accepted but completely ignored — it is there so staff can leave annotations without breaking the import
- Colour coding, bold, italics, borders — all ignored silently (we read cell values only)

**Why this strictness:** Clubs will inevitably try to send back spreadsheets with highlights, strikethroughs, and margin notes. Attempting to interpret these would introduce silent data corruption. The rule is: `assigned_number` column + `request_id` key only. Everything else is decoration.

---

### Data Model (Planned — Not Yet Created)

**New table: `preorder_requests`**
```
id               uuid PK
club_id          uuid FK → clubs
player_id        uuid FK → players (nullable — new players won't have a record yet)
season           int  (e.g. 2027)
first_name       text
last_name        text
year_of_birth    int
size             text
age_group        text  (derived at request time from YOB)
pref_1           int nullable
pref_2           int nullable
pref_3           int nullable
any_number       bool default false
claimed_current  int nullable   (reclaim tickbox value)
assigned_number  int nullable   (set by batch allocation or admin override)
shopify_order_id text           (for FCFS sort — matches orders.shopify_order_id)
paid_at          timestamptz    (for FCFS sort)
status           text           ('pending' | 'allocated' | 'overflow' | 'locked')
created_at       timestamptz default now()
```

**New column: `clubs.preorder_mode`**
```
preorder_mode    text default 'off'   ('off' | 'open' | 'closed' | 'locked')
```

The `preorder_mode` column gates the pre-order widget independently of `is_client`. A club can be `is_client = true` (live widget active) and `preorder_mode = 'open'` simultaneously — the two modes serve different products/seasons and do not interfere with each other.

---

### What Is Not Changing

- **Clash logic in `allocation.ts`** is not touched for pre-order. The batch allocator re-uses `getClashYobWindow` to determine pool boundaries, but does not call `smartCheckNumber`/`suggestNumbersForClubRanked` (those are for real-time stock-based checking).
- **`reserve_jersey` RPC** is not involved in pre-order — there is no inventory to reserve against until after production.
- **The existing live widget** continues operating unchanged for clubs in stock-based mode.
- **BC CSV import** is unchanged — pre-order relies on the same `players` table populated by BC import.

---

## 16. Task #32 / #35 Test Results (2026-06-22)

Verified using a synthetic "H2H Test Club" fixture and `scripts/test-task32-35.ts`, which calls the real exported functions (`isAgeGroupCrossPool`, `smartCheckNumber`, `reserveNumberForPurchase`) under the anon key, the same way the live widget does. All scenarios passed after fixing three real bugs uncovered along the way:

1. **`reserve_jersey` uuid/text mismatch** — `pl.club_id = p_club_id::text` compared a `uuid` column against a `text`-cast parameter, throwing `operator does not exist: uuid = text` for every returning-player reservation (i.e. whenever `playerFirstName`/`playerLastName` were supplied). Fixed in migration `20260622_fix_reserve_jersey_uuid_text_mismatch.sql`.
2. **Missing anon RLS policies on `players` and `competition_age_groups`** — both tables had no SELECT policy for the `anon` role at all, only `admin_full_access` for `authenticated`. Since the public widget runs unauthenticated, this meant `smartCheckNumber`, `suggestNumbersForClubRanked`, `lookupPlayerByName` (Plan B), and the manual cross-pool override path were silently seeing zero rows for every real customer — same-team clash detection was non-functional. Fixed in migration `20260622_add_anon_read_policies_players_cag.sql`, scoped the same way as the existing `widget_read_teams_for_mapped_clubs` policy. **Low blast radius so far**: `shopify_product_club_map` had zero rows before this testing, so no club has gone fully live for checkout yet — but this had to be fixed before any club does.
3. **15-minute fallback defaults left over from the 30-minute change** — the `pending_allocations.expires_at` column default and `reserve_jersey`'s `p_expires_minutes` parameter default were both still 15. The live widget always passes `expiresMinutes: 30` explicitly, so this was a latent fallback-only inconsistency. Fixed in migration `20260622_reserve_jersey_30min_default.sql`.

Also confirmed: `expire_pending_allocations()`, run every minute by a `pg_cron` job, correctly reverts `inventory.status` to `Available` when a hold lapses — this is the actual stock-release mechanism, not anything in application code.
