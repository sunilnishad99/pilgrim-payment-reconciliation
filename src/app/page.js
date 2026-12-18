"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// Money is stored in paise everywhere; format only for display.
function inr(paise) {
  const rupees = (paise || 0) / 100;
  return "₹" + rupees.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const TYPE_LABELS = {
  DUPLICATE_PAYMENT: "Duplicate payment",
  ORDER_PAID_PAYMENT_FAILED: "Paid but payment failed",
  PAYMENT_AMOUNT_SHORT: "Amount short",
  ORPHAN_PAYMENT: "Orphan payment",
  PAYMENT_NOT_SETTLED: "Not settled",
  REFUND_FAILED: "Refund failed",
  CHARGEBACK_DEDUCTED: "Chargeback deducted",
  COD_REMITTANCE_SHORT: "COD short",
  COD_REMITTANCE_MISSING: "COD missing",
  SETTLEMENT_NOT_IN_BANK: "Settlement not in bank",
  BANK_CREDIT_SHORT: "Bank credit short",
  BANK_CREDIT_EXCESS: "Bank credit excess",
};

function KpiCard({ label, value, sub, accent }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${accent || "text-slate-900"}`}>{value}</p>
      {sub ? <p className="mt-1 text-xs text-slate-500">{sub}</p> : null}
    </div>
  );
}

export default function Home() {
  const [summary, setSummary] = useState(null);
  const [exceptions, setExceptions] = useState([]);
  const [typeFilter, setTypeFilter] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const fileInput = useRef(null);

  const load = useCallback(async () => {
    const [s, e] = await Promise.all([
      fetch("/api/summary").then((r) => r.json()),
      fetch("/api/exceptions").then((r) => r.json()),
    ]);
    setSummary(s);
    setExceptions(e.exceptions || []);
  }, []);

  useEffect(() => { load(); }, [load]);

  const visible = useMemo(() => exceptions.filter((e) => {
    if (typeFilter && e.issueType !== typeFilter) return false;
    if (search && ![e.issueType, e.orderId, e.paymentId, e.explanation]
      .join(" ").toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  }), [exceptions, typeFilter, search]);

  async function loadDemo() {
    setBusy("demo"); setMessage("");
    const res = await fetch("/api/import", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ demo: true }),
    }).then((r) => r.json());
    setBusy("");
    setMessage(res.ok ? `Demo data loaded: ${res.exceptions} exceptions found.` : res.error);
    await load();
  }

  async function uploadFiles(event) {
    const files = [...event.target.files];
    if (!files.length) return;
    setBusy("upload"); setMessage("");
    const form = new FormData();
    files.forEach((f) => form.append("files", f));
    const res = await fetch("/api/import", { method: "POST", body: form }).then((r) => r.json());
    setBusy("");
    setMessage(res.ok
      ? `Imported ${res.report.map((r) => `${r.file} (${r.rows})`).join(", ")} — ${res.exceptions} exceptions.`
      : res.error || "Import failed");
    event.target.value = "";
    await load();
  }

  if (!summary) {
    return <main className="mx-auto max-w-6xl p-8 text-slate-600">Loading reconciliation…</main>;
  }

  const s = summary.summary;
  const wh = summary.webhooks;

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
      {/* Header */}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Payment Reconciliation</h1>
          <p className="text-sm text-slate-500">
            Month: <span className="font-semibold text-slate-700">{summary.month}</span>
            {" · "}Cutoff: {summary.cutoff}
            {" · "}Source: {summary.source}
            {" · "}{s.ordersCount.toLocaleString("en-IN")} orders
          </p>
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${s.tiesOut ? "bg-emerald-100 text-emerald-800" : "bg-red-100 text-red-800"}`}>
          {s.tiesOut ? "✓ Totals tie out to the bank" : "✗ Totals do not tie out"}
        </span>
      </header>

      {/* KPI cards */}
      <section className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard label="Expected from customers" value={inr(s.expectedPaise)}
          sub={`Prepaid ${inr(s.prepaidPaise)} · COD ${inr(s.codPaise)}`} />
        <KpiCard label="Received in bank" value={inr(s.receivedPaise)} accent="text-emerald-700"
          sub="Gateway settlements + COD remittances" />
        <KpiCard label="In transit (COD)" value={inr(s.inTransitPaise)} accent="text-amber-600"
          sub={`${s.inTransitCount} orders inside the courier's 10-day window`} />
        <KpiCard label="Exceptions" value={`${s.exceptionsCount}`}
          accent="text-red-600" sub={`${inr(s.exceptionsAmountPaise)} at stake (categories overlap)`} />
      </section>

      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        {/* Totals bridge */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:col-span-2">
          <h2 className="text-base font-bold text-slate-900">Where did the money go?</h2>
          <p className="text-xs text-slate-500">Expected → received, every step explained.</p>
          <table className="mt-3 w-full text-sm">
            <tbody>
              {summary.bridge.map((step, i) => (
                <tr key={step.label} className={i === summary.bridge.length - 1 ? "border-t-2 border-slate-300 font-bold" : "border-b border-slate-100"}>
                  <td className="py-1.5 pr-2 text-slate-600">{step.label}</td>
                  <td className={`py-1.5 text-right tabular-nums ${step.amountPaise < 0 ? "text-red-600" : "text-slate-800"}`}>
                    {i === 0 ? inr(step.amountPaise) : `${step.amountPaise < 0 ? "−" : "+"}${inr(Math.abs(step.amountPaise))}`}
                  </td>
                  <td className="py-1.5 pl-3 text-right tabular-nums text-slate-500">{inr(step.runningPaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-500">
            Final figure equals total bank credits {inr(s.receivedPaise)}.
          </p>

          {summary.watchlist?.length ? (
            <div className="mt-4 rounded-lg bg-amber-50 p-3 text-xs text-amber-900">
              <p className="font-semibold">Watchlist — upcoming deductions</p>
              {summary.watchlist.map((w) => (
                <p key={w.disputeId} className="mt-1">
                  {w.orderId}: lost chargeback {inr(w.amountPaise)} opened {w.openedAt} (after cutoff, not yet deducted).
                </p>
              ))}
            </div>
          ) : null}
        </section>

        {/* Import + webhooks */}
        <section className="flex flex-col gap-6 lg:col-span-3">
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-base font-bold text-slate-900">Import a month</h2>
            <p className="text-xs text-slate-500">
              Upload the store, gateway, settlement, COD and bank files together.
              Files are recognised by their columns, so names do not matter.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button onClick={() => fileInput.current?.click()} disabled={busy}
                className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                {busy === "upload" ? "Importing…" : "Upload CSV files"}
              </button>
              <input ref={fileInput} type="file" multiple accept=".csv,.jsonl" className="hidden" onChange={uploadFiles} />
              <button onClick={loadDemo} disabled={busy}
                className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 disabled:opacity-50">
                {busy === "demo" ? "Loading…" : "Load November demo data"}
              </button>
              <a href="/api/exceptions/export"
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white">
                Download exceptions.csv
              </a>
            </div>
            {message ? <p className="mt-2 text-xs text-slate-600">{message}</p> : null}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-base font-bold text-slate-900">Gateway webhooks</h2>
            <p className="text-xs text-slate-500">
              Endpoint <code className="rounded bg-slate-100 px-1">POST {wh.endpoint}</code> · {wh.secretHint}
            </p>
            <div className="mt-3 grid grid-cols-3 gap-3 text-center sm:grid-cols-6">
              {[
                ["Received", wh.received], ["Processed", wh.processed],
                ["Duplicates ignored", wh.duplicatesIgnored], ["Rejected (bad signature)", wh.rejected],
                ["Payments captured", wh.paymentsCaptured], ["Payments failed", wh.paymentsFailed],
              ].map(([label, value]) => (
                <div key={label} className="rounded-lg bg-slate-50 p-2">
                  <p className="text-lg font-bold text-slate-900">{value}</p>
                  <p className="text-[11px] leading-tight text-slate-500">{label}</p>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-slate-500">
              Signatures are verified with HMAC-SHA256. Duplicate events are processed once,
              and a late “failed” event never downgrades a captured payment.
            </p>
          </div>
        </section>
      </div>

      {/* Exceptions */}
      <section className="mt-6 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-bold text-slate-900">
            Exceptions ({visible.length} of {exceptions.length})
          </h2>
          <input value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search order, payment, keyword…"
            className="w-64 rounded-lg border border-slate-300 px-3 py-1.5 text-sm outline-none focus:border-slate-500" />
        </div>

        <div className="mt-3 flex flex-wrap gap-1.5">
          <button onClick={() => setTypeFilter("")}
            className={`rounded-full px-3 py-1 text-xs font-semibold ${!typeFilter ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600"}`}>
            All ({exceptions.length})
          </button>
          {Object.entries(summary.byType).map(([type, info]) => (
            <button key={type} onClick={() => setTypeFilter(type === typeFilter ? "" : type)}
              className={`rounded-full px-3 py-1 text-xs font-semibold ${typeFilter === type ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600"}`}>
              {TYPE_LABELS[type] || type} ({info.count})
            </button>
          ))}
        </div>

        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="py-2 pr-3">Issue</th>
                <th className="py-2 pr-3">Order</th>
                <th className="py-2 pr-3">Payment / Ref</th>
                <th className="py-2 pr-3 text-right">Amount</th>
                <th className="py-2">What happened</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((e, i) => (
                <tr key={`${e.issueType}-${e.paymentId}-${i}`} className="border-b border-slate-100 align-top">
                  <td className="py-2 pr-3">
                    <span className="rounded bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">
                      {TYPE_LABELS[e.issueType] || e.issueType}
                    </span>
                  </td>
                  <td className="py-2 pr-3 font-mono text-xs">{e.orderId || "—"}</td>
                  <td className="py-2 pr-3 font-mono text-xs">{e.paymentId || "—"}</td>
                  <td className="py-2 pr-3 text-right font-semibold tabular-nums">{inr(e.amountPaise)}</td>
                  <td className="py-2 text-slate-600">{e.explanation}</td>
                </tr>
              ))}
              {!visible.length && (
                <tr><td colSpan={5} className="py-6 text-center text-slate-500">No exceptions match this filter.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <footer className="py-6 text-center text-xs text-slate-400">
        Fees + GST deducted by gateways: {inr(s.feesPaise)} · Refunds deducted: {inr(s.refundsDeductedPaise)}
      </footer>
    </main>
  );
}
