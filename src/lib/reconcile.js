// Reconciliation engine.
//
// Input:  normalised dataset from parse.js (money in paise, time in epoch ms).
// Output: { summary, bridge, exceptions, watchlist }
//
// Rules are written from how the money actually flows, not from specific IDs,
// so next month's files run through the same code:
//   order -> payment captured -> settlement batch -> bank credit
//   COD order -> courier collects -> remittance batch -> bank credit
//
// Two traps this engine is careful about:
//  1. The Razorpay payments export is a UTC calendar month, so captures from
//     the first hours of 1 Nov IST are missing from the file. They still show
//     up in webhook events and settlements, so webhook captures count as
//     payment evidence. Without this, 22 paid orders look "missing".
//  2. "Missing" vs "in transit" depends on a cutoff. We use the last date in
//     the bank / COD files as the cutoff: COD is overdue only after the
//     courier's 10-day window, and a payment is "not settled" only after its
//     normal settlement lag (Razorpay +2 days, Cashfree +1 day).

import { istDate, paiseToRupees } from "./parse.js";

const SETTLEMENT_LAG_DAYS = { razorpay: 2, cashfree: 1 };
const COD_WINDOW_DAYS = 10;

function addDays(dateStr, days) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function sum(rows, pick) {
  return rows.reduce((total, r) => total + pick(r), 0);
}

function fmt(paise) {
  return "Rs " + paiseToRupees(paise).toLocaleString("en-IN", { minimumFractionDigits: 2 });
}

export function reconcile(data) {
  const orders = data.orders || [];
  const refunds = data.refunds || [];
  const chargebacks = data.chargebacks || [];
  const settlements = data.settlements || [];
  const codRemittances = data.codRemittances || [];
  const bankCredits = data.bankCredits || [];

  // ---- Which month are we reconciling? The month most orders belong to (IST).
  const monthCounts = {};
  for (const o of orders) {
    const m = istDate(o.createdAt).slice(0, 7);
    monthCounts[m] = (monthCounts[m] || 0) + 1;
  }
  const month = Object.entries(monthCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  const monthOrders = orders.filter((o) => istDate(o.createdAt).startsWith(month));
  const orderById = new Map(monthOrders.map((o) => [o.orderId, o]));

  // ---- Cutoffs: last dates present in the files we were given.
  const cutoff = [...bankCredits.map((b) => b.date), ...codRemittances.map((c) => c.date)]
    .sort().at(-1) || "";
  const settlementCutoff = settlements.map((s) => s.date).sort().at(-1) || "";

  // ---- Payments: gateway files + webhook captures as evidence (trap 1).
  const paymentById = new Map();
  for (const p of data.payments || []) paymentById.set(p.paymentId, p);
  for (const e of data.webhookEvidence || []) {
    if (e.type !== "payment.captured" || !e.paymentId) continue;
    if (!paymentById.has(e.paymentId)) {
      paymentById.set(e.paymentId, {
        paymentId: e.paymentId, orderId: e.orderId, gateway: e.gateway,
        amountPaise: e.amountPaise, feePaise: 0, taxPaise: 0,
        status: "captured", createdAt: e.at, source: "webhook",
      });
    }
  }
  const payments = [...paymentById.values()];
  const captured = payments.filter((p) => p.status === "captured");
  const capturedByOrder = new Map();
  for (const p of captured) {
    if (!capturedByOrder.has(p.orderId)) capturedByOrder.set(p.orderId, []);
    capturedByOrder.get(p.orderId).push(p);
  }
  for (const list of capturedByOrder.values()) list.sort((a, b) => a.createdAt - b.createdAt);

  const processedRefunds = refunds.filter((r) => r.status === "processed");
  const refundedByPayment = new Map();
  for (const r of processedRefunds) {
    refundedByPayment.set(r.paymentId, (refundedByPayment.get(r.paymentId) || 0) + r.amountPaise);
  }

  const exceptions = [];
  const add = (issueType, orderId, paymentId, amountPaise, explanation) =>
    exceptions.push({ issueType, orderId: orderId || "", paymentId: paymentId || "", amountPaise, explanation });

  // ---- 1. Duplicate captures: order captured more than once, extra not refunded.
  let duplicateExtraPaise = 0; // all extra captures, including refunded ones (for bridge)
  for (const [orderId, list] of capturedByOrder) {
    if (!orderById.has(orderId) || list.length < 2) continue;
    for (const extra of list.slice(1)) {
      duplicateExtraPaise += extra.amountPaise;
      const refunded = refundedByPayment.get(extra.paymentId) || 0;
      if (refunded < extra.amountPaise) {
        add("DUPLICATE_PAYMENT", orderId, extra.paymentId, extra.amountPaise - refunded,
          `Customer was charged twice for this order and the second capture of ${fmt(extra.amountPaise)} has not been refunded.`);
      }
    }
  }

  // ---- 2. Store says paid, but no capture exists (only failed attempts).
  let paidButFailedPaise = 0;
  const failedByOrder = new Map();
  for (const p of payments) {
    if (p.status === "failed") {
      if (!failedByOrder.has(p.orderId)) failedByOrder.set(p.orderId, []);
      failedByOrder.get(p.orderId).push(p);
    }
  }
  for (const o of monthOrders) {
    if (o.paymentMethod !== "prepaid" || o.financialStatus !== "paid") continue;
    if ((capturedByOrder.get(o.orderId) || []).length) continue;
    const failed = (failedByOrder.get(o.orderId) || []).sort((a, b) => a.createdAt - b.createdAt);
    paidButFailedPaise += o.totalPaise;
    add("ORDER_PAID_PAYMENT_FAILED", o.orderId, failed.at(-1)?.paymentId || "", o.totalPaise,
      `Store marked this order paid and delivered it, but the only payment attempt failed, so ${fmt(o.totalPaise)} was never received.`);
  }

  // ---- 3. Captured less than the order total.
  let underpaidPaise = 0;
  for (const o of monthOrders) {
    const list = capturedByOrder.get(o.orderId) || [];
    if (o.paymentMethod !== "prepaid" || list.length !== 1) continue;
    const short = o.totalPaise - list[0].amountPaise;
    if (short > 0) {
      underpaidPaise += short;
      add("PAYMENT_AMOUNT_SHORT", o.orderId, list[0].paymentId, short,
        `Captured ${fmt(list[0].amountPaise)} against an order total of ${fmt(o.totalPaise)}, leaving ${fmt(short)} unpaid.`);
    }
  }

  // ---- 4. Orphan captures: money taken in the month, no such store order.
  // Captures after month-end belong to next month's orders, so they are ignored.
  let orphanPaise = 0;
  for (const p of captured) {
    if (orderById.has(p.orderId)) continue;
    if (!istDate(p.createdAt).startsWith(month)) continue;
    orphanPaise += p.amountPaise;
    add("ORPHAN_PAYMENT", p.orderId, p.paymentId, p.amountPaise,
      `Captured ${fmt(p.amountPaise)} but no store order ${p.orderId} exists, so this money cannot be matched to a sale.`);
  }

  // ---- 5. Captured in the month but never settled (past normal lag).
  const settledPaymentIds = new Set(
    settlements.filter((s) => s.type === "payment").map((s) => s.entityId)
  );
  let notSettledPaise = 0;
  for (const p of captured) {
    if (!orderById.has(p.orderId)) continue;
    if (!istDate(p.createdAt).startsWith(month)) continue;
    if (settledPaymentIds.has(p.paymentId)) continue;
    const expectedBy = addDays(istDate(p.createdAt), SETTLEMENT_LAG_DAYS[p.gateway] ?? 2);
    if (settlementCutoff && expectedBy > settlementCutoff) continue; // still in transit
    notSettledPaise += p.amountPaise;
    add("PAYMENT_NOT_SETTLED", p.orderId, p.paymentId, p.amountPaise,
      `Captured ${fmt(p.amountPaise)} on ${istDate(p.createdAt)} but it never appeared in a settlement batch.`);
  }

  // ---- 6. Failed refunds: customer still owed money.
  for (const r of refunds.filter((x) => x.status === "failed")) {
    add("REFUND_FAILED", r.orderId, r.paymentId, r.amountPaise,
      `Refund ${r.refundId} of ${fmt(r.amountPaise)} failed, so the customer has not received their money back.`);
  }

  // ---- 7. Chargebacks deducted from settlements.
  const disputeById = new Map(chargebacks.map((c) => [c.disputeId, c]));
  const paymentOrder = new Map(payments.map((p) => [p.paymentId, p.orderId]));
  let chargebackDeductedPaise = 0;
  for (const s of settlements.filter((x) => x.type === "adjustment")) {
    const dispute = disputeById.get(s.entityId);
    const amount = Math.abs(s.amountPaise);
    chargebackDeductedPaise += amount;
    add("CHARGEBACK_DEDUCTED", dispute ? paymentOrder.get(dispute.paymentId) || "" : "",
      dispute?.paymentId || s.entityId, amount,
      `Chargeback ${s.entityId} (${dispute?.status || "disputed"}) was deducted from a settlement, taking back ${fmt(amount)}.`);
  }
  // Lost disputes opened after the cutoff are not deducted yet: watchlist.
  const watchlist = chargebacks
    .filter((c) => c.status === "lost" && c.openedAt > cutoff)
    .map((c) => ({
      disputeId: c.disputeId, orderId: paymentOrder.get(c.paymentId) || "",
      paymentId: c.paymentId, amountPaise: c.amountPaise, openedAt: c.openedAt,
      note: "Lost chargeback opened after the cutoff; expect it to be deducted in a later settlement.",
    }));

  // ---- 8 + 9. COD: short remittances, overdue missing, in transit.
  const remittedOrderIds = new Set(codRemittances.map((c) => c.orderId));
  let codShortPaise = 0;
  for (const c of codRemittances) {
    const short = c.collectedPaise - c.remittedPaise;
    if (short > 0) {
      codShortPaise += short;
      add("COD_REMITTANCE_SHORT", c.orderId, c.awb, short,
        `${c.courier} collected ${fmt(c.collectedPaise)} cash but remitted only ${fmt(c.remittedPaise)}, short by ${fmt(short)}.`);
    }
  }
  let codMissingPaise = 0;
  let codInTransitPaise = 0;
  let codInTransitCount = 0;
  for (const o of monthOrders) {
    if (o.paymentMethod !== "cod" || remittedOrderIds.has(o.orderId)) continue;
    const dueDate = o.deliveredAt ? addDays(istDate(o.deliveredAt), COD_WINDOW_DAYS) : "";
    if (dueDate && cutoff && dueDate <= cutoff) {
      codMissingPaise += o.totalPaise;
      add("COD_REMITTANCE_MISSING", o.orderId, "", o.totalPaise,
        `COD order delivered on ${istDate(o.deliveredAt)} but no remittance arrived within the courier's ${COD_WINDOW_DAYS}-day window, so ${fmt(o.totalPaise)} is missing.`);
    } else {
      codInTransitPaise += o.totalPaise;
      codInTransitCount++;
    }
  }

  // ---- 10 + 11. Settlement batches vs bank credits (matched by UTR).
  const bankByRef = new Map();
  for (const b of bankCredits) if (b.creditPaise > 0 && b.ref) bankByRef.set(b.ref, b);
  const batches = new Map();
  for (const s of settlements) {
    if (!batches.has(s.settlementId)) {
      batches.set(s.settlementId, { settlementId: s.settlementId, gateway: s.gateway, utr: s.utr, date: s.date, netPaise: 0 });
    }
    const batch = batches.get(s.settlementId);
    // Net paid = sum(amount - fee - tax); refund/adjustment amounts are negative.
    batch.netPaise += s.amountPaise - s.feePaise - s.taxPaise;
    if (s.date > batch.date) batch.date = s.date;
  }
  let settlementBankGapPaise = 0;
  for (const batch of batches.values()) {
    const credit = bankByRef.get(batch.utr);
    // A batch whose net is negative (only refunds/chargebacks that day) makes
    // no bank credit at all; the gateway carries it forward. Not an exception.
    if (batch.netPaise <= 0) continue;
    if (!credit) {
      if (cutoff && batch.date > cutoff) continue;
      settlementBankGapPaise += batch.netPaise;
      add("SETTLEMENT_NOT_IN_BANK", "", batch.settlementId, batch.netPaise,
        `Settlement batch ${batch.settlementId} (${batch.gateway}, UTR ${batch.utr}) of ${fmt(batch.netPaise)} never reached the bank account.`);
    } else if (credit.creditPaise < batch.netPaise) {
      const short = batch.netPaise - credit.creditPaise;
      settlementBankGapPaise += short;
      add("BANK_CREDIT_SHORT", "", batch.settlementId, short,
        `Bank credited ${fmt(credit.creditPaise)} for settlement batch ${batch.settlementId} instead of ${fmt(batch.netPaise)}, short by ${fmt(short)}.`);
    } else if (credit.creditPaise > batch.netPaise) {
      add("BANK_CREDIT_EXCESS", "", batch.settlementId, credit.creditPaise - batch.netPaise,
        `Bank credited more than the settlement batch ${batch.settlementId} net amount.`);
    }
  }

  // ---- Totals bridge: expected -> received in bank, every step explained.
  const prepaidPaise = sum(monthOrders.filter((o) => o.paymentMethod === "prepaid"), (o) => o.totalPaise);
  const codPaise = sum(monthOrders.filter((o) => o.paymentMethod === "cod"), (o) => o.totalPaise);
  const expectedPaise = prepaidPaise + codPaise;
  const feesPaise = sum(settlements.filter((s) => s.type === "payment"), (s) => s.feePaise + s.taxPaise);
  const refundsDeductedPaise = Math.abs(sum(settlements.filter((s) => s.type === "refund"), (s) => s.amountPaise));
  const bankReceivedPaise = sum(bankCredits, (b) => b.creditPaise);

  const bridgeSteps = [
    ["Expected from customers (prepaid + COD orders)", expectedPaise],
    ["Orders marked paid but payment failed", -paidButFailedPaise],
    ["Underpaid orders shortfall", -underpaidPaise],
    ["Duplicate extra captures", duplicateExtraPaise],
    ["Orphan captures with no store order", orphanPaise],
    ["Captured but never settled", -notSettledPaise],
    ["Gateway fees + GST on settled payments", -feesPaise],
    ["Processed refunds deducted", -refundsDeductedPaise],
    ["Chargeback adjustments deducted", -chargebackDeductedPaise],
    ["Settlement batches missing or short in bank", -settlementBankGapPaise],
    ["COD remittance shortfalls", -codShortPaise],
    ["COD overdue missing", -codMissingPaise],
    ["COD in transit, not yet due", -codInTransitPaise],
  ];
  let running = 0;
  const bridge = bridgeSteps.map(([label, amountPaise], i) => {
    running = i === 0 ? amountPaise : running + amountPaise;
    return { label, amountPaise, runningPaise: running };
  });

  exceptions.sort((a, b) => b.amountPaise - a.amountPaise);

  const byType = {};
  for (const e of exceptions) {
    byType[e.issueType] = byType[e.issueType] || { count: 0, amountPaise: 0 };
    byType[e.issueType].count++;
    byType[e.issueType].amountPaise += e.amountPaise;
  }

  return {
    month,
    cutoff,
    settlementCutoff,
    summary: {
      expectedPaise,
      prepaidPaise,
      codPaise,
      receivedPaise: bankReceivedPaise,
      inTransitPaise: codInTransitPaise,
      inTransitCount: codInTransitCount,
      feesPaise,
      refundsDeductedPaise,
      exceptionsCount: exceptions.length,
      exceptionsAmountPaise: sum(exceptions, (e) => e.amountPaise),
      ordersCount: monthOrders.length,
      // Proof line: bridge end should equal money that reached the bank.
      bridgeEndPaise: running,
      tiesOut: running === bankReceivedPaise,
    },
    bridge,
    exceptions,
    byType,
    watchlist,
  };
}

// exceptions.csv with exactly the columns the brief asks for.
export function exceptionsToCsv(exceptions) {
  const escape = (v) => (/[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = ["issue_type,order_id,payment_id,amount,explanation"];
  for (const e of exceptions) {
    lines.push([
      e.issueType, e.orderId, e.paymentId,
      paiseToRupees(e.amountPaise).toFixed(2), e.explanation,
    ].map(escape).join(","));
  }
  return lines.join("\n") + "\n";
}
