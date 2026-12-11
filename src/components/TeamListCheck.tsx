// FILE: src/components/TeamListCheck.tsx
// Pre-Order Manager → "Check Against Team List". Upload the club's team list(s) and see which
// pre-orders are on them. Read-only: nothing here changes an order. Logic: src/services/teamListCheck.ts.
import React, { useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { ClipboardCheck, Download, Upload, X } from "lucide-react";
import {
  parseTeamListWorkbook, checkOrdersAgainstTeamList, buildTeamListReportWorkbook,
  type OrderCheck, type OrderForCheck, type ParsedTeamList, type TeamListCheckResult, type TeamListPlayer,
} from "../services/teamListCheck";

const orderName = (o: OrderForCheck) => `${o.first_name} ${o.last_name}`.trim();
const paid = (o: OrderForCheck) => (o.paid_at ? new Date(o.paid_at).toLocaleDateString() : "—");
const playerName = (p: TeamListPlayer | null) => (p ? `${p.firstName} ${p.lastName}`.trim() : "—");

const Th: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <th className="px-3 py-2 text-left text-[11px] font-semibold text-gray-500 uppercase tracking-wide whitespace-nowrap">{children}</th>
);
const Td: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = "" }) => (
  <td className={`px-3 py-2 text-xs text-gray-800 align-top ${className}`}>{children}</td>
);

const Section: React.FC<{ title: string; count: number; tone: "red" | "amber" | "gray" | "green"; help: string; children: React.ReactNode; open?: boolean }> = ({ title, count, tone, help, children, open = true }) => {
  const toneCls = { red: "border-red-200 bg-red-50 text-red-800", amber: "border-amber-200 bg-amber-50 text-amber-900", gray: "border-gray-200 bg-gray-50 text-gray-800", green: "border-green-200 bg-green-50 text-green-800" }[tone];
  return (
    <details open={open && count > 0} className="border rounded-lg bg-white">
      <summary className={`cursor-pointer select-none px-4 py-2.5 rounded-lg border-b-0 text-sm font-semibold flex items-center justify-between ${toneCls}`}>
        <span>{title}</span>
        <span className="text-xs font-bold">{count}</span>
      </summary>
      <div className="px-4 py-3">
        <p className="text-xs text-gray-600 mb-3">{help}</p>
        {count === 0 ? <p className="text-xs text-gray-400 italic">None.</p> : <div className="overflow-x-auto">{children}</div>}
      </div>
    </details>
  );
};

const OrderTable: React.FC<{ rows: OrderCheck[]; showList: boolean }> = ({ rows, showList }) => (
  <table className="min-w-full">
    <thead>
      <tr className="border-b">
        <Th>Ordered as</Th><Th>Birth yr</Th><Th>Age group</Th><Th>Product</Th><Th>Size</Th><Th>Order #</Th><Th>Paid</Th>
        {showList && <><Th>Closest on the list</Th><Th>Team</Th><Th>Why</Th></>}
      </tr>
    </thead>
    <tbody>
      {rows.map(oc => (
        <tr key={oc.order.id} className="border-b last:border-0">
          <Td className="font-medium">{orderName(oc.order)}</Td>
          <Td>{oc.order.year_of_birth ?? "—"}</Td>
          <Td>{oc.order.age_group ?? "—"}</Td>
          <Td>{oc.order.product_type ?? "—"}</Td>
          <Td>{oc.order.size ?? "—"}</Td>
          <Td>{oc.order.order_number ?? "—"}</Td>
          <Td>{paid(oc.order)}</Td>
          {showList && <>
            <Td className="font-medium">{playerName(oc.player)}{oc.player?.yob ? ` (${oc.player.yob})` : ""}</Td>
            <Td>{oc.player?.team ?? "—"}</Td>
            <Td className="text-amber-800">{oc.reason || "—"}</Td>
          </>}
        </tr>
      ))}
    </tbody>
  </table>
);

/** The results, separate from the upload step so it can be rendered on its own. */
export const TeamListResults: React.FC<{ result: TeamListCheckResult }> = ({ result: r }) => (
  <div className="space-y-3">
    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center">
      {[
        { label: "Matched", n: r.matched.length, cls: "bg-green-50 text-green-800 border-green-200" },
        { label: "Please check", n: r.check.length, cls: "bg-amber-50 text-amber-900 border-amber-200" },
        { label: "Not on list", n: r.notOnList.length, cls: "bg-red-50 text-red-800 border-red-200" },
        { label: "Ordered twice", n: r.duplicates.length, cls: "bg-amber-50 text-amber-900 border-amber-200" },
        { label: "No order yet", n: r.noOrder.length, cls: "bg-gray-50 text-gray-800 border-gray-200" },
      ].map(c => (
        <div key={c.label} className={`border rounded-lg py-2 ${c.cls}`}>
          <div className="text-lg font-bold leading-none">{c.n}</div>
          <div className="text-[11px] mt-1">{c.label}</div>
        </div>
      ))}
    </div>

    <Section title="Not on the team list" count={r.notOnList.length} tone="red"
      help="No one on the list has this name or anything close. If they aren't a player, delete their entry in the Manager table (trash icon) before you run the allocation, or they will take a number. Cancel their order in Shopify too: cancelling there does not remove the entry.">
      <OrderTable rows={r.notOnList} showList={false} />
    </Section>

    <Section title="Close but not exact: please check with the club" count={r.check.length} tone="amber"
      help="These look like someone on the list but the name or birth year isn't identical. Confirm each one with the club. If it is the same person, correct the name on their order afterwards in the Manager table.">
      <OrderTable rows={r.check} showList />
    </Section>

    <Section title="Ordered more than once" count={r.duplicates.length} tone="amber"
      help="More than one order matches the same player on the list.">
      <table className="min-w-full">
        <thead><tr className="border-b"><Th>Player on the list</Th><Th>Team</Th><Th>Orders</Th></tr></thead>
        <tbody>
          {r.duplicates.map((d, i) => (
            <tr key={i} className="border-b last:border-0">
              <Td className="font-medium">{playerName(d.player)}</Td>
              <Td>{d.player.team ?? "—"}</Td>
              <Td>{d.orders.map(o => `${orderName(o.order)} (${o.order.order_number ?? "no order #"})`).join("; ")}</Td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>

    <Section title="On the team list, no order yet" count={r.noOrder.length} tone="gray"
      help="Players on the list with no matching order. They may not have ordered yet, or ordered under a different name (check 'Not on the team list' above).">
      <table className="min-w-full">
        <thead><tr className="border-b"><Th>Player</Th><Th>Team</Th><Th>Birth yr</Th></tr></thead>
        <tbody>
          {r.noOrder.map((p, i) => (
            <tr key={i} className="border-b last:border-0">
              <Td className="font-medium">{playerName(p)}</Td><Td>{p.team ?? "—"}</Td><Td>{p.yob ?? "—"}</Td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>

    <Section title="Matched" count={r.matched.length} tone="green" open={false}
      help="Exact name match with someone on the list (and the birth year, where both have one).">
      <OrderTable rows={r.matched} showList />
    </Section>
  </div>
);

interface Props {
  /** Pre-order rows of the selected club + season, excluding unpaid roster rows. */
  orders: OrderForCheck[];
  clubName: string;
  season: string;
  /** The age group the window is currently open for, if any. */
  defaultAgeGroup: string | null;
  onClose: () => void;
}

const TeamListCheck: React.FC<Props> = ({ orders, clubName, season, defaultAgeGroup, onClose }) => {
  const ageGroups = useMemo(() => [...new Set(orders.map(o => o.age_group).filter((g): g is string => !!g))].sort(), [orders]);
  const [ageGroup, setAgeGroup] = useState<string>(defaultAgeGroup && ageGroups.includes(defaultAgeGroup) ? defaultAgeGroup : "");
  const [parsed, setParsed] = useState<ParsedTeamList | null>(null);
  const [fileNames, setFileNames] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const scoped = useMemo(() => orders.filter(o => !ageGroup || o.age_group === ageGroup), [orders, ageGroup]);
  const result = useMemo(() => (parsed ? checkOrdersAgainstTeamList(scoped, parsed.players) : null), [parsed, scoped]);

  const handleFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files: File[] = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const combined: ParsedTeamList = { players: [], sheets: [], warnings: [] };
      for (const f of files) {
        const wb = XLSX.read(await f.arrayBuffer(), { type: "array", cellDates: true });
        const p = parseTeamListWorkbook(wb);
        const tag = files.length > 1 ? `${f.name}: ` : "";
        combined.players.push(...p.players.map(pl => ({ ...pl, where: `${f.name} · ${pl.where}` })));
        combined.sheets.push(...p.sheets.map(s => ({ ...s, name: files.length > 1 ? `${f.name} / ${s.name}` : s.name })));
        combined.warnings.push(...p.warnings.map(w => tag + w));
      }
      if (combined.players.length === 0) {
        setParsed(null);
        setFileNames([]);
        setError(combined.warnings.join(" ") || "No players were found in that file.");
      } else {
        setParsed(combined);
        setFileNames(files.map(f => f.name));
      }
    } catch {
      setParsed(null);
      setFileNames([]);
      setError("Couldn't read that file. Please use an Excel (.xlsx / .xls) or CSV file.");
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = () => {
    if (!result) return;
    const heading = `${clubName} · ${season}${ageGroup ? ` · ${ageGroup}` : ""} · checked against ${fileNames.join(", ")}`;
    const wb = buildTeamListReportWorkbook(result, heading);
    const safe = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    XLSX.writeFile(wb, `${safe(clubName)}_${safe(season)}${ageGroup ? `_${ageGroup}` : ""}_team_list_check.xlsx`);
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center pt-10 px-4 pb-6" role="dialog" aria-modal="true" aria-label="Check against team list">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-5xl max-h-[88vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b">
          <div className="flex items-center gap-2 font-semibold text-gray-900">
            <ClipboardCheck size={16} className="text-indigo-600" />
            Check orders against a team list
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700" aria-label="Close"><X size={16} /></button>
        </div>

        <div className="px-5 py-4 overflow-y-auto">
          <p className="text-sm text-gray-700">
            Upload the team list(s) the club sent (Excel or CSV, one or several files). This only <strong>compares</strong>: it doesn't change any order.
            Remove non-players <strong>before</strong> you run the allocation, because every order takes a number.
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-gray-600">
              Check orders for
              <select value={ageGroup} onChange={e => setAgeGroup(e.target.value)} className="border rounded px-2 py-1.5 text-sm text-gray-800">
                <option value="">All age groups</option>
                {ageGroups.map(g => <option key={g} value={g}>{g}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-2 px-4 py-2 border border-indigo-300 text-indigo-700 bg-indigo-50 rounded-lg text-sm font-medium hover:bg-indigo-100 cursor-pointer">
              <Upload size={15} />
              {parsed ? "Choose different file(s)" : "Choose team list file(s)"}
              <input ref={inputRef} type="file" accept=".xlsx,.xls,.csv" multiple onChange={handleFiles} className="hidden" />
            </label>
            {result && (
              <button type="button" onClick={handleDownload} className="flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50">
                <Download size={15} />
                Download report (Excel)
              </button>
            )}
            {busy && <span className="text-xs text-gray-500">Reading…</span>}
          </div>

          {error && <div className="mt-3 p-3 rounded text-sm bg-red-50 text-red-800">{error}</div>}

          {parsed && result && (
            <div className="mt-4">
              <div className="text-xs text-gray-600 mb-3 space-y-0.5">
                <p>
                  Checked <strong>{result.ordersChecked}</strong> order{result.ordersChecked !== 1 ? "s" : ""}
                  {ageGroup ? <> for <strong>{ageGroup}</strong></> : ""} against <strong>{result.playersOnList}</strong> player{result.playersOnList !== 1 ? "s" : ""} on the list ({fileNames.join(", ")}).
                </p>
                {parsed.sheets.map((s, i) => (
                  <p key={i} className="text-gray-500">Read "{s.name}": {s.players} players ({s.columns}).</p>
                ))}
                {parsed.warnings.map((w, i) => <p key={i} className="text-amber-700">⚠ {w}</p>)}
              </div>
              {result.ordersChecked === 0
                ? <div className="p-3 rounded text-sm bg-amber-50 text-amber-900">There are no orders {ageGroup ? `for ${ageGroup} ` : ""}to check yet.</div>
                : <TeamListResults result={result} />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default TeamListCheck;
