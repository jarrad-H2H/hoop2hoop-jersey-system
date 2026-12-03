// Verifies the North Gold Coast rules (ALLOCATION_LOGIC.md §2f) against live Wolves data,
// exactly as JerseyWidget calls allocation.ts (public key, so clashes come back without names and
// holders are matched by record id). Read-only. Holders as of 2026-10-19:
//   #29 Piper Thams (SLG.2, kept from last season)   #40 Violet Emmett (SLG.1)
//   #27 Oliver Garland (14B.2)   #30 Noah Turner (18B.1), teammate of Callum Honeycombe
// Run with: npx tsx scripts/test-ngc-rules.ts
import { supabase } from "../src/services/supabase";
import { smartCheckNumber, suggestNumbersForClubRanked, lookupPlayerByName, BuyerGender } from "../src/services/allocation";

const WOLVES = "ffdf0cca-757a-491a-b43f-ae04aa8f5d47";
const CELTICS = "1cc438ea-a37e-4cc8-a41b-ab0b596bd475";
const YEAR = 2026;
let failures = 0;
function check(label: string, condition: boolean) {
  console.log(`${condition ? "PASS" : "FAIL"} - ${label}`);
  if (!condition) failures++;
}

/** Record ids for a player's exact name (exact names don't use the birth year). */
async function idsOf(firstName: string, lastName: string): Promise<string[]> {
  const r = await lookupPlayerByName({ clubId: WOLVES, firstName, lastName, yearOfBirth: YEAR });
  return r.candidates ? r.candidates.map((c) => c.playerId) : r.playerId ? [r.playerId] : [];
}

/** A new buyer as the widget sends them (Layer 1): birth-year window always on, picked team additive. */
async function newBuyerClash(n: number, yob: number, gender: BuyerGender, team?: string) {
  const r = await smartCheckNumber(WOLVES, n, {
    seasonYear: YEAR, yearOfBirth: yob, teamName: team, enforceYobWindow: true,
    selectedTeamCode: team, buyerGender: gender, productType: "default",
  });
  return r.clashes.map((p) => p.id);
}

const blockedBy = (clashIds: string[], holderIds: string[]) => clashIds.some((id) => holderIds.includes(id));

async function main() {
  const { data: wolvesNgc } = await supabase.rpc("club_uses_ngc_clash_rules", { p_club_id: WOLVES });
  const { data: celticsNgc } = await supabase.rpc("club_uses_ngc_clash_rules", { p_club_id: CELTICS });
  check("Wolves plays North Gold Coast (rules on)", wolvesNgc === true);
  check("Celtics does not (rules off)", celticsNgc === false);

  const [piper, violet, oliver, noah] = await Promise.all([
    idsOf("Piper", "Thams"), idsOf("Violet", "Emmett"), idsOf("Oliver", "Garland"), idsOf("Noah", "Turner"),
  ]);
  check("fixture players found by exact name", [piper, violet, oliver, noah].every((ids) => ids.length > 0));

  // Rule 1: SLG number pool
  check("SLG.1 girl: #40 blocked (SLG.1 teammate)", blockedBy(await newBuyerClash(40, 2010, "Female", "SLG.1"), violet));
  check("SLG.1 girl: #29 blocked (SLG.2 girl kept from last season)", blockedBy(await newBuyerClash(29, 2010, "Female", "SLG.1"), piper));
  check("SLG.2 girl: #40 blocked (pool covers every SLG team)", blockedBy(await newBuyerClash(40, 2010, "Female", "SLG.2"), violet));
  check("girl born 2008, team 'I don't know': #29 blocked (12+ = SLG pool)", blockedBy(await newBuyerClash(29, 2008, "Female"), piper));
  check("girl born 2013, team 'I don't know': #40 blocked (12+ = SLG pool)", blockedBy(await newBuyerClash(40, 2013, "Female"), violet));
  check("girl born 2015 (U12), 'I don't know': #29 NOT blocked (pool is 12+)", (await newBuyerClash(29, 2015, "Female")).length === 0);

  // Rule 2: boys' and girls' teams never block each other
  check("boy born 2008 (U20): #40 NOT blocked by an SLG girl", (await newBuyerClash(40, 2008, "Male")).length === 0);
  check("boy born 2013 (U14): #29 NOT blocked by an SLG girl", (await newBuyerClash(29, 2013, "Male")).length === 0);
  check("boy born 2013 (U14): #27 still blocked (Oliver Garland, boy, same age)", blockedBy(await newBuyerClash(27, 2013, "Male"), oliver));
  check("girl born 2013: #27 NOT blocked by a boys' team player", (await newBuyerClash(27, 2013, "Female")).length === 0);

  // Plan B fix: a returning Seahawks player who also picks their own team keeps teammate blocking
  const c = await lookupPlayerByName({ clubId: WOLVES, firstName: "Callum", lastName: "Honeycombe", yearOfBirth: 2009 });
  for (const picked of [undefined, "18B.1"]) {
    const r = await smartCheckNumber(WOLVES, 30, {
      seasonYear: YEAR, yearOfBirth: 2009, ageGroup: "U18", divisionCode: c.divisionCode, teamName: c.teamName ?? undefined,
      excludePlayerId: c.playerId, enforceYobWindow: false, selectedTeamCode: picked, buyerGender: "Male", productType: "default",
    });
    check(`Plan B Callum (team list: ${picked ?? "I don't know"}): #30 blocked (teammate Noah Turner)`,
      blockedBy(r.clashes.map((p) => p.id), noah));
  }

  // Number grid: an SLG girl never sees any SLG girl's number; boys' numbers aren't held against her
  const grid = (await suggestNumbersForClubRanked({
    clubId: WOLVES, size: "3XS", seasonYear: YEAR, yearOfBirth: 2010, ageGroup: "U18", teamName: "SLG.1",
    enforceYobWindow: true, selectedTeamCode: "SLG.1", buyerGender: "Female", productType: "default", limit: 30,
  })).map((s) => s.jersey_number);
  console.log(`   3XS grid for an SLG.1 girl: ${grid.sort((a, b) => a - b).join(", ")}`);
  check("SLG.1 girl's 3XS grid excludes SLG numbers 29, 31, 32, 40", [29, 31, 32, 40].every((n) => !grid.includes(n)));
  // 3XS #37 (also boys-only) was sold on 19 Oct 2026, so only #34 is still in stock to check.
  check("SLG.1 girl's 3XS grid offers boys-only number 34", grid.includes(34));

  // Wolves' SLG-only women's jersey (product only_age_group = "SLG", 2026-12-03): the SLG pool
  // applies to every buyer, even a girl under 12 who picks "I don't know".
  const slgJersey = { productType: "womens", productAgeGroup: "SLG" };
  const r29 = await smartCheckNumber(WOLVES, 29, {
    seasonYear: YEAR, yearOfBirth: 2015, enforceYobWindow: true, buyerGender: "Female", ...slgJersey,
  });
  check("SLG jersey, girl born 2015, 'I don't know': #29 blocked (Piper Thams, SLG pool)", blockedBy(r29.clashes.map((p) => p.id), piper));
  const { data: slgMap } = await supabase.from("shopify_product_club_map")
    .select("only_age_group").eq("club_id", WOLVES).eq("shopify_product_id", "15518697226539").maybeSingle();
  check("the SLG setting is on the Wolves women's jersey link", (slgMap as any)?.only_age_group === "SLG");
  const g12 = (await suggestNumbersForClubRanked({
    clubId: WOLVES, size: "G12", seasonYear: YEAR, yearOfBirth: 2015, ageGroup: "U12",
    enforceYobWindow: true, buyerGender: "Female", limit: 30, ...slgJersey,
  })).map((s) => s.jersey_number).sort((a, b) => a - b);
  console.log(`   SLG jersey G12 grid: ${g12.join(", ")}`);
  check("SLG jersey G12 grid offers its own stock (0, 5) and nothing from the main jersey", g12.join(",") === "0,5");

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll checks passed");
}

main();
