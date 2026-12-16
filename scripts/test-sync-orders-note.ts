// Tests buildOrderNote in api/preorder/sync-orders.ts: the Shopify order note the pre-order lock
// (and Re-sync Shopify Orders) writes. In-memory only; never calls Shopify.
// Run: npx tsx scripts/test-sync-orders-note.ts
import { buildOrderNote } from "../api/preorder/sync-orders";

let passed = 0, failed = 0;
function check(name: string, got: string, want: string) {
  if (got === want) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.log(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); }
}
const quinn = { jerseyNumber: 0, jerseyNumberDisplay: null, firstName: "Quinn", lastName: "Morrison", jerseyName: "MORRISON" };
const chuky = { jerseyNumber: 0, jerseyNumberDisplay: "00", firstName: "Chuky", lastName: "Ofili", jerseyName: "OFILI" };

// 1. No note yet: just the allocation block
check("empty note", buildOrderNote(null, [quinn]), "JERSEY ALLOCATIONS:\nMORRISON — Jersey #0");

// 2. The customer's own note is kept, block underneath (Megan Stanley's size-change note)
const megan = "**SIZE CHANGES REQUESTED**\nPlaying shirts - 12";
check("customer note kept", buildOrderNote(megan, [quinn]), `${megan}\n\nJERSEY ALLOCATIONS:\nMORRISON — Jersey #0`);

// 3. Re-sync of the same numbers changes nothing (no second block)
const once = buildOrderNote(megan, [quinn]);
check("re-sync not doubled", buildOrderNote(once, [quinn]), once);

// 4. Re-sync after a number change replaces the old line
check("changed number replaces old", buildOrderNote(once, [{ ...quinn, jerseyNumber: 9 }]), `${megan}\n\nJERSEY ALLOCATIONS:\nMORRISON — Jersey #9`);

// 5. Text added after the block (after a blank line) survives a re-sync
const withLater = `${once}\n\nCustomer called 18 Dec`;
check("later text kept", buildOrderNote(withLater, [quinn]), `${megan}\n\nCustomer called 18 Dec\n\nJERSEY ALLOCATIONS:\nMORRISON — Jersey #0`);

// 6. 00 shows as 00; no confirmed jersey name falls back to the full name
check("00 and full name", buildOrderNote("", [chuky, { ...quinn, jerseyName: null }]), "JERSEY ALLOCATIONS:\nOFILI — Jersey #00\nQuinn Morrison — Jersey #0");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
