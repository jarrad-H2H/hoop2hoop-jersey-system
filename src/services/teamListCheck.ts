// FILE: src/services/teamListCheck.ts
// Compares a club's pre-orders with the team list(s) the club supplies afterwards.
// Read-only: nothing here writes to the database. Used by the Pre-Order Manager's
// "Check Against Team List" (src/components/TeamListCheck.tsx).
//
// Why it exists: a pre-order club (Logan Thunder Rep, U14 round, Dec 2026) takes orders with no
// roster behind them, so anyone can order. When the team lists arrive the club needs to know
//   - which orders are NOT on any list (remove them BEFORE running the allocation, or they take numbers),
//   - which are close but not exact (spelling, nicknames, names the wrong way round, birth year),
//   - who ordered twice, and who is on a list but hasn't ordered yet.
import * as XLSX from "xlsx";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TeamListPlayer {
  firstName: string;
  lastName: string;
  yob: number | null;
  team: string | null;
  /** Where it came from, e.g. "U14 Boys sheet, row 5". */
  where: string;
  /** The list had a single name column, so the first/last split is a guess. */
  fullNameOnly: boolean;
}

export interface ParsedTeamList {
  players: TeamListPlayer[];
  /** One line per sheet: how it was read. */
  sheets: Array<{ name: string; players: number; columns: string }>;
  warnings: string[];
}

/** The fields of a pre-order row this check needs (a PreorderRequest satisfies it). */
export interface OrderForCheck {
  id: string;
  first_name: string;
  last_name: string;
  year_of_birth: number | null;
  product_type?: string | null;
  gender?: string | null;
  age_group: string | null;
  size?: string | null;
  status: string;
  order_number: string | null;
  paid_at: string | null;
}

export type Verdict = "match" | "check" | "not_on_list";

export interface OrderCheck {
  order: OrderForCheck;
  verdict: Verdict;
  /** The list player it matched (or the closest one, for "check"). */
  player: TeamListPlayer | null;
  /** Plain-English explanation. */
  reason: string;
}

export interface TeamListCheckResult {
  ordersChecked: number;
  playersOnList: number;
  matched: OrderCheck[];
  check: OrderCheck[];
  notOnList: OrderCheck[];
  /** A list player who has more than one order (any verdict except not_on_list). */
  duplicates: Array<{ player: TeamListPlayer; orders: OrderCheck[] }>;
  /** On a list, with no order matching them. */
  noOrder: TeamListPlayer[];
  warnings: string[];
}

// ── Names ─────────────────────────────────────────────────────────────────────

/** Letters only, lower case, accents removed: "O'Riley", "O’RILEY" and "Oriley" all compare equal. */
export function normName(s: unknown): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

function lev(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] : 1 + Math.min(prev[j - 1], prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[n];
}

/** How many letters may differ and still count as "a slip" (longer names tolerate two). */
const slipLimit = (a: string, b: string) => (Math.max(a.length, b.length) >= 8 ? 2 : 1);

/**
 * Nicknames that aren't simply the start of the full name ("Alex" is, "Tom" for Thomas isn't). Each line
 * is one set; a name may sit in two (Charlie). These only ever give "please check", never a match.
 */
const NICKNAMES: string[][] = [
  ["thomas", "tom", "tommy"],
  ["william", "will", "bill", "billy", "willie"],
  ["robert", "rob", "robbie", "bob", "bobby"],
  ["michael", "mike", "mikey", "mick", "micky"],
  ["james", "jim", "jimmy", "jamie"],
  ["jonathan", "john", "jon", "jonny", "johnny"],
  ["joseph", "joe", "joey"],
  ["jacob", "jake", "jakey"],
  ["anthony", "ant", "tony"],
  ["edward", "ed", "eddie", "ted", "teddy"],
  ["theodore", "theo", "ted", "teddy"],
  ["richard", "rich", "rick", "ricky"],
  ["charles", "charlie"],
  ["charlotte", "charlie", "charli", "lottie"],
  ["oliver", "ollie", "olly"],
  ["lachlan", "lachie", "lachy", "lockie"],
  ["harrison", "harry"],
  ["henry", "harry"],
  ["andrew", "andy", "drew"],
  ["steven", "stephen", "steve", "stevie"],
  ["patrick", "pat", "paddy"],
  ["benjamin", "ben", "benji", "benny"],
  ["nathaniel", "nathan", "nate", "nat"],
  ["nicholas", "nick", "nic", "nicky"],
  ["zachary", "zachariah", "zach", "zac", "zack", "zak"],
  ["sebastian", "seb"],
  ["francis", "frank", "frankie"],
  ["frances", "fran", "frankie"],
  ["alexander", "alex", "xander"],
  ["alexandra", "alex", "lexi", "lexie"],
  ["isabella", "isabelle", "isabel", "izzy", "izzie", "issy", "bella", "belle"],
  ["elizabeth", "liz", "lizzie", "lizzy", "beth", "libby", "eliza"],
  ["katherine", "catherine", "kate", "katie", "kat"],
  ["abigail", "abby", "abbie", "abi"],
  ["gabriella", "gabrielle", "gabby", "gabbie"],
  ["gabriel", "gabe"],
  ["madeleine", "madeline", "madison", "maddy", "maddie"],
  ["olivia", "liv", "livvy"],
  ["amelia", "millie", "milly"],
  ["matilda", "tilly", "tillie"],
  ["eleanor", "ellie", "nell"],
  ["penelope", "penny"],
  ["victoria", "tori", "vicky"],
  ["josephine", "jo", "josie"],
  ["mackenzie", "kenzie", "mac"],
];

/** Is one first name a short form or nickname of the other? Both already normalised. */
const isShortForm = (a: string, b: string) =>
  (Math.min(a.length, b.length) >= 2 && (a.startsWith(b) || b.startsWith(a))) ||
  NICKNAMES.some(set => set.includes(a) && set.includes(b));

/**
 * Same name with a different "ee" sound at the end: Lowrie/Lowry, Lillee/Lilly, Mackenzie/Mackenzey
 * (Northside Wizards QSL, 2026-12-15: "Ella Lowrie" ordered, list said "Ella Lowry"). Both already
 * normalised. Needs 3+ letters before the ending, so short names like Lee/Ly never pair up.
 */
const eeEnding = (s: string) => s.replace(/(ie|ey|ee|y|i)$/, "y");
const sameExceptEnding = (a: string, b: string) =>
  a !== b && eeEnding(a) === eeEnding(b) && eeEnding(a).length >= 4;

type NameKind = "exact" | "swapped" | "near" | "none";

function compareNames(
  orderFirst: string, orderLast: string, p: TeamListPlayer
): { kind: NameKind; note: string } {
  const of = normName(orderFirst), ol = normName(orderLast);
  const pf = normName(p.firstName), pl = normName(p.lastName);
  if (!of && !ol) return { kind: "none", note: "" };
  const oFull = of + ol, pFull = pf + pl;
  const listName = `${p.firstName} ${p.lastName}`.trim();

  if (oFull === pFull) return { kind: "exact", note: "" };
  if (of && ol && oFull === pl + pf) return { kind: "swapped", note: "first name and surname are the other way round" };

  const nickname = { kind: "near" as const, note: `same surname, first name looks like a short form or nickname (ordered "${orderFirst}", list "${p.firstName}")` };

  if (p.fullNameOnly) {
    // One name column on the list: where the surname starts is a guess, so compare the whole name.
    const d = Math.min(lev(oFull, pFull), lev(oFull, pl + pf));
    if (d <= slipLimit(oFull, pFull)) return { kind: "near", note: `spelled slightly differently on the list ("${listName}")` };
    if (ol === pl && of && pf && isShortForm(of, pf)) return nickname;
    return { kind: "none", note: "" };
  }

  if (ol === pl) {
    if (of && pf && isShortForm(of, pf)) return nickname;
    if (lev(of, pf) <= slipLimit(of, pf) || sameExceptEnding(of, pf)) {
      return { kind: "near", note: `same surname, first name spelled differently (ordered "${orderFirst}", list "${p.firstName}")` };
    }
  }
  if (of === pf) {
    if (lev(ol, pl) <= slipLimit(ol, pl) || sameExceptEnding(ol, pl)) {
      return { kind: "near", note: `same first name, surname spelled differently (ordered "${orderLast}", list "${p.lastName}")` };
    }
    if (Math.min(ol.length, pl.length) >= 3 && (ol.endsWith(pl) || pl.endsWith(ol))) {
      return { kind: "near", note: `same first name, surname is longer or shorter on the list (ordered "${orderLast}", list "${p.lastName}")` };
    }
  }
  if (lev(of, pf) <= 1 && lev(ol, pl) <= 1) {
    return { kind: "near", note: `both names spelled slightly differently (list "${listName}")` };
  }
  if (of && ol && lev(oFull, pl + pf) <= 1) {
    return { kind: "near", note: `names the other way round and spelled slightly differently (list "${listName}")` };
  }
  return { kind: "none", note: "" };
}

// ── Reading a team list ───────────────────────────────────────────────────────

type Col = "first" | "last" | "full" | "team" | "yob";
const HEADER_ALIASES: Record<Col, string[]> = {
  first: ["firstname", "first", "givenname", "givennames", "fname", "forename", "firstnames"],
  last: ["lastname", "surname", "familyname", "last", "lname"],
  full: ["name", "fullname", "player", "playername", "playersname", "member", "membername", "participant", "participantname"],
  team: ["team", "teamname", "division", "squad", "grade"],
  yob: ["yob", "yearofbirth", "birthyear", "dob", "dateofbirth", "birthdate", "born", "birthday"],
};
const GENERIC_SHEET = /^(sheet|roster|players?|team ?list|list|teams?|export|data)\s*\d*$/i;

function headerCol(cell: unknown): Col | null {
  const k = normName(cell);
  if (!k) return null;
  for (const col of Object.keys(HEADER_ALIASES) as Col[]) {
    if (HEADER_ALIASES[col].includes(k)) return col;
  }
  return null;
}

export function parseYear(v: unknown): number | null {
  if (v == null || v === "") return null;
  if (v instanceof Date && !isNaN(v.getTime())) {
    // Excel dates can land a few hours either side of midnight; nudge to midday before reading the year.
    return new Date(v.getTime() + 12 * 3600 * 1000).getUTCFullYear();
  }
  if (typeof v === "number") {
    if (v >= 1950 && v <= 2030) return Math.round(v);
    if (v > 10000 && v < 80000) { // an Excel date serial
      return new Date(Date.UTC(1899, 11, 30) + v * 86400000 + 12 * 3600 * 1000).getUTCFullYear();
    }
    return null;
  }
  const m = String(v).match(/(?:^|\D)(19[5-9]\d|20[0-3]\d)(?:\D|$)/);
  return m ? Number(m[1]) : null;
}

function splitFullName(raw: string): { first: string; last: string } {
  const s = raw.trim().replace(/\s+/g, " ");
  if (s.includes(",")) { // "Surname, First"
    const [last, ...rest] = s.split(",");
    return { first: rest.join(" ").trim(), last: last.trim() };
  }
  const parts = s.split(" ");
  if (parts.length === 1) return { first: "", last: parts[0] };
  const last = parts.pop() as string;
  return { first: parts.join(" "), last };
}

export function parseTeamListWorkbook(wb: XLSX.WorkBook): ParsedTeamList {
  const players: TeamListPlayer[] = [];
  const sheets: ParsedTeamList["sheets"] = [];
  const warnings: string[] = [];
  const multi = wb.SheetNames.length > 1;

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "", raw: true, blankrows: false });
    if (rows.length === 0) continue;

    // Find the header row among the first few rows.
    let headerIdx = -1;
    let cols: Partial<Record<Col, number>> = {};
    for (let r = 0; r < Math.min(rows.length, 12); r++) {
      const found: Partial<Record<Col, number>> = {};
      (rows[r] as unknown[]).forEach((cell, c) => {
        const col = headerCol(cell);
        if (col && found[col] === undefined) found[col] = c;
      });
      if ((found.first !== undefined && found.last !== undefined) || found.full !== undefined) {
        headerIdx = r;
        cols = found;
        break;
      }
    }

    const sheetTeam = multi || !GENERIC_SHEET.test(sheetName.trim()) ? sheetName.trim() : null;
    let fullNameOnly = false;
    let start = 0;
    let description = "";

    if (headerIdx >= 0) {
      start = headerIdx + 1;
      fullNameOnly = !(cols.first !== undefined && cols.last !== undefined);
      description = fullNameOnly
        ? `name = column ${String.fromCharCode(65 + (cols.full as number))}`
        : `first name = column ${String.fromCharCode(65 + (cols.first as number))}, surname = column ${String.fromCharCode(65 + (cols.last as number))}`;
    } else {
      // No recognisable header: if column A looks like names, use it.
      const colA = rows.map(r => String((r as unknown[])[0] ?? "").trim()).filter(Boolean);
      const looksLikeNames = colA.length >= 3 && colA.filter(v => /[A-Za-z]/.test(v) && !/^\d+$/.test(v)).length >= colA.length * 0.8;
      if (!looksLikeNames) {
        warnings.push(`Sheet "${sheetName}": couldn't find name columns (looked for First name / Surname, or Name), so it was skipped.`);
        continue;
      }
      cols = { full: 0 };
      fullNameOnly = true;
      description = "no header row: used column A as the player's name";
      warnings.push(`Sheet "${sheetName}": no header row found, so column A was read as each player's full name.`);
    }
    if (cols.team !== undefined) description += `, team = column ${String.fromCharCode(65 + cols.team)}`;
    else if (sheetTeam) description += `, team = sheet name "${sheetTeam}"`;
    if (cols.yob !== undefined) description += `, birth year = column ${String.fromCharCode(65 + cols.yob)}`;

    let count = 0;
    for (let r = start; r < rows.length; r++) {
      const row = rows[r] as unknown[];
      let first = "", last = "";
      if (!fullNameOnly) {
        first = String(row[cols.first as number] ?? "").trim();
        last = String(row[cols.last as number] ?? "").trim();
      } else {
        const raw = String(row[cols.full as number] ?? "").trim();
        if (!raw) continue;
        ({ first, last } = splitFullName(raw));
      }
      if (!first && !last) continue;
      // Skip a repeated header row inside the data.
      if (headerCol(first) === "first" && headerCol(last) === "last") continue;
      // Skip rows with no letters in the name (totals, stray numbers).
      if (!/[A-Za-z]/.test(first + last)) continue;
      const team = cols.team !== undefined ? String(row[cols.team] ?? "").trim() || sheetTeam : sheetTeam;
      players.push({
        firstName: first,
        lastName: last,
        yob: cols.yob !== undefined ? parseYear(row[cols.yob]) : null,
        team,
        where: `${sheetName}, row ${r + 1}`,
        fullNameOnly,
      });
      count++;
    }
    sheets.push({ name: sheetName, players: count, columns: description });
  }

  if (players.length === 0 && warnings.length === 0) warnings.push("No players were found in that file.");

  // The same name appearing twice on the lists makes matches less certain.
  const seen = new Map<string, number>();
  for (const p of players) {
    const k = normName(p.firstName) + normName(p.lastName);
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const dupNames = [...seen.entries()].filter(([, n]) => n > 1).length;
  if (dupNames > 0) warnings.push(`${dupNames} name${dupNames !== 1 ? "s appear" : " appears"} more than once on the list (shown as separate players).`);

  return { players, sheets, warnings };
}

// ── The check ─────────────────────────────────────────────────────────────────

interface Candidate { player: TeamListPlayer; kind: NameKind; note: string; yobAgrees: boolean | null; rank: number }

function candidatesFor(order: OrderForCheck, players: TeamListPlayer[]): Candidate[] {
  const out: Candidate[] = [];
  for (const p of players) {
    const { kind, note } = compareNames(order.first_name, order.last_name, p);
    if (kind === "none") continue;
    const yobAgrees = order.year_of_birth != null && p.yob != null ? order.year_of_birth === p.yob : null;
    // Lower rank = better: exact beats swapped beats near; a matching birth year breaks ties, a clashing one is worse.
    const rank = (kind === "exact" ? 0 : kind === "swapped" ? 10 : 20) + (yobAgrees === true ? 0 : yobAgrees === null ? 1 : 5);
    out.push({ player: p, kind, note, yobAgrees, rank });
  }
  return out.sort((a, b) => a.rank - b.rank);
}

export function checkOrdersAgainstTeamList(orders: OrderForCheck[], players: TeamListPlayer[]): TeamListCheckResult {
  const matched: OrderCheck[] = [];
  const check: OrderCheck[] = [];
  const notOnList: OrderCheck[] = [];

  for (const order of orders) {
    const cands = candidatesFor(order, players);
    if (cands.length === 0) {
      notOnList.push({ order, verdict: "not_on_list", player: null, reason: "No one on the team list has this name, or anything close to it." });
      continue;
    }
    const best = cands[0];
    const sameNameOnList = cands.filter(c => c.kind === "exact");
    const yobNote = best.yobAgrees === false
      ? `birth year differs (ordered ${order.year_of_birth}, list ${best.player.yob})`
      : "";

    if (best.kind === "exact" && best.yobAgrees !== false) {
      const extra = sameNameOnList.length > 1
        ? `${sameNameOnList.length} players on the lists share this name (${sameNameOnList.map(c => c.player.team ?? "no team").join(", ")})`
        : "";
      matched.push({ order, verdict: "match", player: best.player, reason: extra });
      continue;
    }
    const reasons: string[] = [];
    if (best.kind === "exact") reasons.push("exact name match");
    else reasons.push(best.note);
    if (yobNote) reasons.push(yobNote);
    check.push({ order, verdict: "check", player: best.player, reason: reasons.join("; ") });
  }

  // A list player with more than one order.
  const byPlayer = new Map<TeamListPlayer, OrderCheck[]>();
  for (const oc of [...matched, ...check]) {
    if (!oc.player) continue;
    if (!byPlayer.has(oc.player)) byPlayer.set(oc.player, []);
    byPlayer.get(oc.player)!.push(oc);
  }
  const duplicates = [...byPlayer.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([player, list]) => ({ player, orders: list }));

  const noOrder = players.filter(p => !byPlayer.has(p));

  return {
    ordersChecked: orders.length,
    playersOnList: players.length,
    matched, check, notOnList, duplicates, noOrder,
    warnings: [],
  };
}

// ── Export ────────────────────────────────────────────────────────────────────

const orderRow = (oc: OrderCheck) => ({
  "Ordered as": `${oc.order.first_name} ${oc.order.last_name}`.trim(),
  "Birth year (order)": oc.order.year_of_birth ?? "",
  "Age group": oc.order.age_group ?? "",
  "Product": oc.order.product_type ?? "",
  "Size": oc.order.size ?? "",
  "Order #": oc.order.order_number ?? "",
  "Paid": oc.order.paid_at ? new Date(oc.order.paid_at).toLocaleString() : "",
  "Status": oc.order.status,
  "On the list as": oc.player ? `${oc.player.firstName} ${oc.player.lastName}`.trim() : "",
  "Team": oc.player?.team ?? "",
  "Birth year (list)": oc.player?.yob ?? "",
  "Note": oc.reason,
});

export function buildTeamListReportWorkbook(r: TeamListCheckResult, heading: string): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  const summary = [
    { Item: heading, Count: "" },
    { Item: "Orders checked", Count: r.ordersChecked },
    { Item: "Players on the team list(s)", Count: r.playersOnList },
    { Item: "Matched", Count: r.matched.length },
    { Item: "Close but not exact: please check", Count: r.check.length },
    { Item: "Not on the team list", Count: r.notOnList.length },
    { Item: "Players who ordered more than once", Count: r.duplicates.length },
    { Item: "On the list, no order yet", Count: r.noOrder.length },
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary), "Summary");
  const add = (name: string, rows: Record<string, unknown>[]) =>
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.length ? rows : [{ Note: "None" }]), name);
  add("Not on list", r.notOnList.map(orderRow));
  add("Check", r.check.map(orderRow));
  add("Ordered more than once", r.duplicates.flatMap(d => d.orders.map(orderRow)));
  add("No order yet", r.noOrder.map(p => ({ Player: `${p.firstName} ${p.lastName}`.trim(), Team: p.team ?? "", "Birth year": p.yob ?? "", Where: p.where })));
  add("Matched", r.matched.map(orderRow));
  return wb;
}
