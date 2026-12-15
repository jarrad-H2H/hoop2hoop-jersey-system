// Test for the Pre-Order Manager's "Check Against Team List" (src/services/teamListCheck.ts).
// Pure functions + in-memory spreadsheets: no database, no network. Names are made up but copy the
// kinds of mistakes seen in real club data (spelling slips, nicknames, swapped names, twins).
// Run: npx tsx scripts/test-team-list-check.ts
import * as XLSX from "xlsx";
import {
  parseTeamListWorkbook, checkOrdersAgainstTeamList, buildTeamListReportWorkbook, normName, parseYear,
  type OrderForCheck, type TeamListPlayer,
} from "../src/services/teamListCheck";

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ FAIL: " + m); } };

const wbFrom = (sheets: Record<string, unknown[][]>) => {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  // Round-trip through a real xlsx file so the reader sees what Excel would give it.
  return XLSX.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { type: "buffer", cellDates: true });
};

let n = 0;
const order = (first: string, last: string, yob: number | null = 2013, extra: Partial<OrderForCheck> = {}): OrderForCheck => ({
  id: `o${++n}`, first_name: first, last_name: last, year_of_birth: yob, product_type: "mens", gender: null,
  age_group: "U14", size: "M", status: "pending", order_number: `H2H${1000 + n}`, paid_at: "2026-12-12T01:00:00Z", ...extra,
});
const player = (first: string, last: string, team: string | null = "U14 Boys", yob: number | null = null, fullNameOnly = false): TeamListPlayer =>
  ({ firstName: first, lastName: last, yob, team, where: "test", fullNameOnly });

(async () => {
  console.log("\n1. Reading team lists");
  {
    let p = parseTeamListWorkbook(wbFrom({ Roster: [["Team", "First Name", "Surname", "Year of Birth"], ["U14 Boys 1", "Sam", "Jones", 2013], ["U14 Boys 1", "Lee", "Park", 2012], ["", "", "", ""], ["U14 Boys 2", "Kai", "Nolan", 2013]] }));
    ok(p.players.length === 3, `reads 3 players (got ${p.players.length})`);
    ok(p.players[0].team === "U14 Boys 1" && p.players[2].team === "U14 Boys 2", "team comes from the Team column");
    ok(p.players[0].yob === 2013 && !p.players[0].fullNameOnly, "birth year read; first/surname columns are trusted");

    p = parseTeamListWorkbook(wbFrom({ "U14 Boys 1": [["Player Name"], ["Sam Jones"], ["Park, Lee"], ["Kai Te Rangi"]], "U14 Boys 2": [["Name", "DOB"], ["Ava Nolan", new Date(Date.UTC(2013, 5, 15, 12))]] }));
    ok(p.players.length === 4, `reads 4 players across 2 sheets (got ${p.players.length})`);
    ok(p.players[0].team === "U14 Boys 1" && p.players[3].team === "U14 Boys 2", "team comes from the sheet name when there are several sheets");
    ok(p.players[1].firstName === "Lee" && p.players[1].lastName === "Park", `"Park, Lee" is read as Lee Park`);
    ok(p.players[2].firstName === "Kai Te" && p.players[2].lastName === "Rangi" && p.players[2].fullNameOnly, "single-column names are split at the last space and flagged as a guess");
    ok(p.players[3].yob === 2013, "a date of birth gives the year");

    p = parseTeamListWorkbook(wbFrom({ Sheet1: [["Sam Jones"], ["Lee Park"], ["Kai Nolan"], ["Ava Hill"]] }));
    ok(p.players.length === 4 && p.players[0].team === null, "no header row: column A is read as names (single generic sheet = no team)");
    ok(p.warnings.some(w => /no header row/i.test(w)), "…and it says so");

    p = parseTeamListWorkbook(wbFrom({ Notes: [["Please see attached"], ["Thanks"]] }));
    ok(p.players.length === 0 && p.warnings.length > 0, "an unreadable sheet is skipped with a warning");

    p = parseTeamListWorkbook(wbFrom({ A: [["Name", "Year of birth"], ["Sam Jones", "12/03/2013"], ["Lee Park", 41000], ["Kai Nolan", "2012"]] }));
    ok(p.players[0].yob === 2013 && p.players[2].yob === 2012, "birth year from text dates and plain years");
    ok(parseYear(41000) === 2012, "an Excel date serial gives its year");

    p = parseTeamListWorkbook(wbFrom({ A: [["First name", "Surname"], ["Sam", "Jones"], ["Sam", "Jones"], ["Lee", "Park"]] }));
    ok(p.warnings.some(w => /more than once/.test(w)), "a name repeated on the list is mentioned");
  }

  console.log("\n2. Matching orders to the list");
  const list: TeamListPlayer[] = [
    player("Sam", "Jones", "U14 Boys 1", 2013),
    player("Jordan", "Hennessey", "U14 Boys 1"),
    player("Zoë", "O'Brien", "U14 Boys 2"),
    player("Alexander", "Park", "U14 Boys 2"),
    player("Hunter", "Wilson", "U14 Boys 1"),
    player("Orlando", "Wilson", "U14 Boys 2"),
    player("Mason", "Suckling", "U14 Boys 1"),
    player("Kai", "Nolan", "U14 Boys 2", 2013),
    player("Riley", "Chen", "U14 Boys 1"),
  ];
  {
    const orders = [
      order("sam", "JONES"),                 // exact, other case
      order("Zoe", "O’BRIEN"),               // accent + curly apostrophe
      order("Jordan", "Hennessy"),           // surname slip
      order("Alex", "Park"),                 // short form of Alexander
      order("Wilson", "Hunter"),             // swapped
      order("Kai", "Nolan", 2012),           // exact but birth year differs
      order("Max", "Suckling"),              // brother of someone on the list, NOT on the list
      order("Totally", "Unknown"),           // not on list
      order("Hunter", "Wilson"),             // second order for Hunter
    ];
    const r = checkOrdersAgainstTeamList(orders, list);
    const byName = (name: string) => [...r.matched, ...r.check, ...r.notOnList].filter(x => `${x.order.first_name} ${x.order.last_name}` === name);
    ok(byName("sam JONES")[0].verdict === "match", "same name, different capitals → matched");
    ok(byName("Zoe O’BRIEN")[0].verdict === "match", "accents and curly apostrophes are ignored → matched");
    ok(byName("Jordan Hennessy")[0].verdict === "check" && /surname spelled differently/.test(byName("Jordan Hennessy")[0].reason), "surname spelling slip → 'check' with the reason");
    ok(byName("Alex Park")[0].verdict === "check" && /short form|nickname/.test(byName("Alex Park")[0].reason), "short form of a first name → 'check'");
    ok(byName("Wilson Hunter")[0].verdict === "check" && /other way round/.test(byName("Wilson Hunter")[0].reason), "names the wrong way round → 'check'");
    ok(byName("Kai Nolan")[0].verdict === "check" && /birth year differs \(ordered 2012, list 2013\)/.test(byName("Kai Nolan")[0].reason), "exact name but different birth year → 'check' with both years");
    ok(byName("Max Suckling")[0].verdict === "not_on_list", "a brother who isn't on the list is NOT matched to Mason");
    ok(byName("Totally Unknown")[0].verdict === "not_on_list", "a stranger is 'not on the list'");
    ok(r.duplicates.length === 1 && r.duplicates[0].player.firstName === "Hunter" && r.duplicates[0].orders.length === 2, "Hunter Wilson ordering twice (once swapped) is flagged");
    ok(r.noOrder.map(p => p.firstName).sort().join(",") === "Mason,Orlando,Riley", `list players with no order: Mason (his brother Max ordered, not him), Orlando and Riley (got ${r.noOrder.map(p => p.firstName).sort().join(",")})`);
    ok(r.ordersChecked === 9 && r.playersOnList === 9, "counts are right");
    ok(r.matched.length + r.check.length + r.notOnList.length === r.ordersChecked, "every order lands in exactly one group");
  }

  console.log("\n3. Twins, shared names and single-column lists");
  {
    const twins = [player("Hunter", "Wilson", "A"), player("Orlando", "Wilson", "A")];
    const r = checkOrdersAgainstTeamList([order("Orlando", "Wilson"), order("Hunter", "Wilson")], twins);
    ok(r.matched.length === 2 && r.noOrder.length === 0 && r.duplicates.length === 0, "twins each match their own name, no confusion");
    const same = [player("Sam", "Jones", "Boys 1", 2013), player("Sam", "Jones", "Boys 2", 2011)];
    const r2 = checkOrdersAgainstTeamList([order("Sam", "Jones", 2011)], same);
    ok(r2.matched.length === 1 && r2.matched[0].player?.team === "Boys 2", "two players with the same name: the birth year picks the right one");
    const r3 = checkOrdersAgainstTeamList([order("Sam", "Jones", null)], same);
    ok(r3.matched.length === 1 && /share this name/.test(r3.matched[0].reason), "two players with the same name and no birth year to tell them apart: matched, with a note");
    const full = [player("Kai Te", "Rangi", "A", null, true)];
    const r4 = checkOrdersAgainstTeamList([order("Kai", "Te Rangi"), order("Kai", "Terangi")], full);
    ok(r4.matched.length === 2, "single-column list: where the surname starts doesn't matter");
    const empty = checkOrdersAgainstTeamList([order("A", "B")], []);
    ok(empty.notOnList.length === 1, "an empty list leaves every order 'not on the list'");
    ok(normName("Zoë O’Brien-Smith") === "zoeobriensmith", "name normalising");
  }

  console.log("\n3b. Nicknames that aren't the start of the full name");
  {
    const roll = [player("Thomas", "Baxter"), player("Oliver", "Grant"), player("Charlotte", "Reid"), player("Thomas", "Vale", "A", null, true)];
    const r = checkOrdersAgainstTeamList([order("Tom", "Baxter"), order("Ollie", "Grant"), order("Charlie", "Reid"), order("Tom", "Vale")], roll);
    ok(r.check.length === 4 && r.notOnList.length === 0, `Tom, Ollie and Charlie are found (check ${r.check.length}, not on list ${r.notOnList.length})`);
    ok(r.check.every(c => /short form or nickname/.test(c.reason)), "each one says it looks like a nickname, so a person confirms it");
    ok(r.noOrder.length === 0, "those players no longer show as 'no order yet'");
    const r2 = checkOrdersAgainstTeamList([order("Charles", "Reid"), order("Tom", "Grant")], roll);
    ok(r2.notOnList.length === 2, "Charles is not Charlotte, and a nickname never crosses to a different person");
    const r3 = checkOrdersAgainstTeamList([order("Tom", "Baxter")], [player("Thomas", "Baxter"), player("Tom", "Baxter")]);
    ok(r3.matched.length === 1 && r3.matched[0].player?.firstName === "Tom", "an exact name still beats a nickname");
  }

  console.log("\n3c. Northside QSL list (2026-12-15): Jake for Jacob, and -ie/-y endings");
  {
    const roll = [player("Jacob", "Mells"), player("Ella", "Lowry"), player("Zara", "Lowry"), player("Lillee", "Hansen"), player("Bree", "Lee")];
    const r = checkOrdersAgainstTeamList([order("Jake", "Mells"), order("Ella", "Lowrie"), order("Zara", "Lowrie"), order("Lilly", "Hansen")], roll);
    ok(r.check.length === 4 && r.notOnList.length === 0, `Jake Mells, Ella and Zara Lowrie, Lilly Hansen are found (check ${r.check.length}, not on list ${r.notOnList.length})`);
    ok(r.check.find(c => c.order.first_name === "Ella")?.player?.firstName === "Ella", "Ella Lowrie is linked to Ella Lowry, not her sister Zara");
    const r2 = checkOrdersAgainstTeamList([order("Lucy", "Lowrie"), order("Bree", "Ly")], roll);
    ok(r2.notOnList.length === 2, "a different first name with the Lowrie surname, or Lee/Ly (too short), is still not on the list");
  }

  console.log("\n4. Excel report");
  {
    const r = checkOrdersAgainstTeamList([order("Sam", "Jones"), order("Totally", "Unknown")], list);
    const wb = buildTeamListReportWorkbook(r, "Test Club 2026/2027 U14");
    ok(wb.SheetNames.join("|") === "Summary|Not on list|Check|Ordered more than once|No order yet|Matched", `sheets: ${wb.SheetNames.join(", ")}`);
    const notOn = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets["Not on list"]);
    ok(notOn.length === 1 && notOn[0]["Ordered as"] === "Totally Unknown" && notOn[0]["Order #"] !== "", "'Not on list' sheet lists the order with its order number");
    const check = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets["Check"]);
    ok(check.length === 1 && check[0]["Note"] === "None", "an empty group says 'None' instead of being blank");
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
