// FCFS pre-order allocation: the club setting "Men and women can share numbers"
// (widget_config.mens_womens_share_numbers, Northside Wizards QSL 2026-12-09).
// Pure logic, no DB. Run with: npx tsx scripts/test-fcfs-mens-womens.ts
import { allocateFcfs, type PreorderRequest } from "../src/services/preorder";

let failures = 0;
function check(label: string, condition: boolean) {
  console.log(`${condition ? "PASS" : "FAIL"} - ${label}`);
  if (!condition) failures++;
}

let seq = 0;
function req(over: Partial<PreorderRequest>): PreorderRequest {
  seq++;
  return {
    id: `r${seq}`,
    club_id: "club",
    first_name: `Player${seq}`,
    last_name: "Test",
    year_of_birth: 2000,
    size: "L",
    age_group: "QSL",
    pref_1: null,
    pref_2: null,
    pref_3: null,
    any_number: false,
    claimed_current: null,
    gender: null,
    product_type: null,
    assigned_number: null,
    shopify_order_id: null,
    order_number: null,
    paid_at: `2026-12-09T0${Math.min(seq, 9)}:00:00Z`,
    status: "pending",
    created_at: "2026-12-09T00:00:00Z",
    ...over,
  };
}
const numberOf = (result: ReturnType<typeof allocateFcfs>, id: string) =>
  result.updates.find(u => u.id === id)?.assigned_number ?? null;

// 1. Setting off (every other club): a man and a woman can't both have #7.
{
  const man = req({ product_type: "mens", pref_1: 7, pref_2: 23 });
  const woman = req({ product_type: "womens", pref_1: 7, pref_2: 11 });
  const r = allocateFcfs([man, woman]);
  check("setting off: the man (paid first) gets #7, the woman gets her 2nd choice #11",
    numberOf(r, man.id) === 7 && numberOf(r, woman.id) === 11);
}

// 2. Setting on: a man and a woman both get #7.
{
  const man = req({ product_type: "mens", pref_1: 7 });
  const woman = req({ product_type: "womens", pref_1: 7 });
  const r = allocateFcfs([man, woman], { mensWomensShareNumbers: true });
  check("setting on: a man and a woman both get #7",
    numberOf(r, man.id) === 7 && numberOf(r, woman.id) === 7);
}

// 3. Setting on: two men still can't share.
{
  const first = req({ product_type: "mens", pref_1: 7, pref_2: 23 });
  const second = req({ product_type: "mens", pref_1: 7, pref_2: 23 });
  const r = allocateFcfs([first, second], { mensWomensShareNumbers: true });
  check("setting on: two men can't share — the second man gets his 2nd choice #23",
    numberOf(r, first.id) === 7 && numberOf(r, second.id) === 23);
}

// 4. Setting on: an older order with no product or gender recorded holds #7 → nobody else gets #7.
{
  const old = req({ status: "allocated", assigned_number: 7 });
  const man = req({ product_type: "mens", pref_1: 7, pref_2: 8 });
  const woman = req({ product_type: "womens", pref_1: 7, pref_2: 9 });
  const r = allocateFcfs([old, man, woman], { mensWomensShareNumbers: true });
  check("setting on: an order with no product or gender recorded blocks #7 for both men and women",
    numberOf(r, man.id) === 8 && numberOf(r, woman.id) === 9);
}

// 5. Setting on: gender alone (no product recorded) still puts an order on the right side,
//    and a second allocation round keeps the first round's numbers.
{
  const manRound1 = req({ status: "allocated", assigned_number: 7, gender: "Male" });
  const woman = req({ gender: "Female", pref_1: 7 });
  const man = req({ gender: "Male", pref_1: 7, pref_2: 10 });
  const r = allocateFcfs([manRound1, woman, man], { mensWomensShareNumbers: true });
  check("setting on, round 2: a woman can take #7 held by a man from round 1; another man can't",
    numberOf(r, woman.id) === 7 && numberOf(r, man.id) === 10 && numberOf(r, manRound1.id) === null);
}

// 6. Setting on: "any number is fine" fills each side from the lowest free number.
{
  const man = req({ product_type: "mens", any_number: true });
  const woman = req({ product_type: "womens", any_number: true });
  const man2 = req({ product_type: "mens", any_number: true });
  const r = allocateFcfs([man, woman, man2], { mensWomensShareNumbers: true });
  check("setting on, any number: men get #0 and #1, the woman gets #0",
    numberOf(r, man.id) === 0 && numberOf(r, man2.id) === 1 && numberOf(r, woman.id) === 0);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll checks passed");
