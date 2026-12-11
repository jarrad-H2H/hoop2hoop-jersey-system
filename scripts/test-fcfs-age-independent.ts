// FCFS pre-order allocation: the club setting "Age groups are independent"
// (widget_config.age_groups_independent, Logan Thunder Rep 2026-12-11).
// Pure logic, no DB. Run with: npx tsx scripts/test-fcfs-age-independent.ts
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
    year_of_birth: 2013,
    size: "M",
    age_group: "U14",
    pref_1: null,
    pref_2: null,
    pref_3: null,
    any_number: false,
    claimed_current: null,
    gender: null,
    product_type: "mens",
    assigned_number: null,
    shopify_order_id: null,
    order_number: null,
    paid_at: `2026-12-11T0${Math.min(seq, 9)}:00:00Z`,
    status: "pending",
    created_at: "2026-12-11T00:00:00Z",
    ...over,
  };
}
const held = (over: Partial<PreorderRequest>) => req({ status: "allocated", age_group: "U16", year_of_birth: 2012, paid_at: "2026-09-25T00:00:00Z", ...over });
const numberOf = (result: ReturnType<typeof allocateFcfs>, id: string) =>
  result.updates.find(u => u.id === id)?.assigned_number ?? null;

// 1. Setting off (every other club): a U16 boy born 2012 holding #7 blocks a U14 boy born 2013.
{
  const u16 = held({ assigned_number: 7 });
  const u14 = req({ pref_1: 7, pref_2: 23 });
  const r = allocateFcfs([u16, u14]);
  check("setting off: the U14 boy is blocked from #7 and gets his 2nd choice #23", numberOf(r, u14.id) === 23);
}

// 2. Setting on: the same U14 boy gets his first choice.
{
  const u16 = held({ assigned_number: 7 });
  const u14 = req({ pref_1: 7, pref_2: 23 });
  const r = allocateFcfs([u16, u14], { ageGroupsIndependent: true });
  check("setting on: the U14 boy gets #7 even though a U16 boy born a year earlier holds it", numberOf(r, u14.id) === 7);
}

// 3. Setting on: two players in the SAME age group still can't share.
{
  const a = req({ pref_1: 7, pref_2: 11 });
  const b = req({ pref_1: 7, pref_2: 11 });
  const r = allocateFcfs([a, b], { ageGroupsIndependent: true });
  check("setting on: two U14 boys can't share — the second (paid later) gets his 2nd choice #11",
    numberOf(r, a.id) === 7 && numberOf(r, b.id) === 11);
}

// 4. Setting on, 'any number': a U16 holder doesn't use up the U14 boy's numbers.
{
  const held0 = held({ assigned_number: 0 });
  const held1 = held({ assigned_number: 1 });
  const u14 = req({ any_number: true });
  const r = allocateFcfs([held0, held1, u14], { ageGroupsIndependent: true });
  check("setting on, any number: the U14 boy is given #0 (U16's #0 and #1 don't count)", numberOf(r, u14.id) === 0);
  const r2 = allocateFcfs([held0, held1, u14]);
  check("setting off, any number: he skips #0 and #1 (held by U16 boys born within a year)", numberOf(r2, u14.id) === 2);
}

// 5. Setting on + men and women sharing (Logan's real combination): the test boy and girl, both born 2013,
//    both ask for 7 / 23 / 11 while U16 players born 2012-13 hold those numbers.
{
  const prior = [
    held({ product_type: "mens", assigned_number: 7 }), held({ product_type: "mens", assigned_number: 7, year_of_birth: 2013 }),
    held({ product_type: "mens", assigned_number: 11 }), held({ product_type: "mens", assigned_number: 23 }),
    held({ product_type: "womens", assigned_number: 7 }), held({ product_type: "womens", assigned_number: 11 }),
  ];
  const boy = req({ product_type: "mens", gender: "Male", pref_1: 7, pref_2: 23, pref_3: 11 });
  const girl = req({ product_type: "womens", gender: "Female", pref_1: 7, pref_2: 23, pref_3: 11 });
  const on = allocateFcfs([...prior, boy, girl], { ageGroupsIndependent: true, mensWomensShareNumbers: true });
  check("Logan setup: the boy and the girl both get their first choice #7", numberOf(on, boy.id) === 7 && numberOf(on, girl.id) === 7);
  const off = allocateFcfs([...prior, boy, girl], { mensWomensShareNumbers: true });
  check("sharing only (independence off): the boy loses all three choices, the girl gets #23",
    numberOf(off, boy.id) !== 7 && numberOf(off, boy.id) !== 23 && numberOf(off, boy.id) !== 11 && numberOf(off, girl.id) === 23);
}

// 6. Setting on: a later round still treats the earlier U14 allocations as taken.
{
  const round1 = req({ status: "allocated", assigned_number: 7, paid_at: "2026-12-11T01:00:00Z" });
  const round2 = req({ pref_1: 7, pref_2: 9, paid_at: "2026-12-14T01:00:00Z" });
  const r = allocateFcfs([round1, round2], { ageGroupsIndependent: true });
  check("setting on, round 2: a number already allocated in the same age group is still taken", numberOf(r, round2.id) === 9);
}

// 7. Setting on: the old round's numbers don't matter for a different age group, even with no birth year.
{
  const u16 = held({ assigned_number: 7, year_of_birth: null });
  const u12 = req({ age_group: "U12", year_of_birth: null, pref_1: 7 });
  const r = allocateFcfs([u16, u12], { ageGroupsIndependent: true });
  check("setting on: U12 can have #7 too (U12 round later)", numberOf(r, u12.id) === 7);
}

console.log(failures === 0 ? "\nAll checks passed" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
