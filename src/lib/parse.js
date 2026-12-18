// File parsing + normalisation.
//
// Every source file speaks a slightly different language:
//   - Razorpay amounts are in PAISE, Cashfree / orders / bank in RUPEES.
//   - Razorpay timestamps are Unix seconds (UTC), Cashfree times are IST text,
//     settlement dates are DD/MM/YYYY, bank dates are DD-Mon-YYYY.
// We convert everything once, here, into one common shape:
//   - money  -> integer paise (no floating point surprises when adding)
//   - time   -> epoch milliseconds
//   - dates  -> "YYYY-MM-DD" (IST calendar date)
// The reconciliation engine then never has to think about file formats.

// "1234.50" (rupees) -> 123450 (paise). Handles "", "-", commas.
export function rupeesToPaise(value) {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(String(value).replace(/,/g, "").trim());
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function paiseToRupees(paise) {
  return Math.round(paise) / 100;
}

// Minimal CSV parser that understands quoted fields and "" escapes.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field); field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = (r[idx] ?? "").trim(); });
    return obj;
  });
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Epoch ms -> IST calendar date "YYYY-MM-DD".
export function istDate(epochMs) {
  return new Date(epochMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// "DD-MM-YYYY HH:MM:SS" in IST -> epoch ms.
function parseIstDateTime(text) {
  const m = String(text).match(/(\d{2})-(\d{2})-(\d{4})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return Date.parse(text) || 0;
  const [, d, mo, y, h, mi, s] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s) - IST_OFFSET_MS;
}

// "DD/MM/YYYY" -> "YYYY-MM-DD"
function parseSlashDate(text) {
  const m = String(text).match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(text).slice(0, 10);
}

const MONTHS = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
// "DD-Mon-YYYY" -> "YYYY-MM-DD"
function parseBankDate(text) {
  const m = String(text).match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})/);
  if (!m) return String(text).slice(0, 10);
  return `${m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, "0")}`;
}

// Detect what kind of file this is from its header row, not its file name,
// so a reviewer can upload next month's files with any names.
export function detectKind(headers, fileName = "") {
  const h = new Set(headers);
  if (h.has("order_id") && h.has("payment_method")) return "orders";
  if (h.has("order_receipt") && h.has("amount")) return "razorpayPayments";
  if (h.has("cf_payment_id")) return "cashfreePayments";
  if (h.has("refund_id") && h.has("payment_id")) return "refunds";
  if (h.has("dispute_id")) return "chargebacks";
  if (h.has("settlement_id") && h.has("entity_id")) return "razorpaySettlements";
  if (h.has("settlement_id") && h.has("transfer_type")) return "cashfreeSettlements";
  if (h.has("awb") && h.has("cod_collected")) return "codRemittances";
  if (h.has("narration") && h.has("balance")) return "bankCredits";
  if (fileName.endsWith(".jsonl")) return "webhookEvidence";
  return null;
}

// Parse one uploaded file into normalised rows. Returns { kind, rows }.
export function parseFile(fileName, text) {
  if (fileName.endsWith(".jsonl") || text.trimStart().startsWith("{")) {
    const rows = text.split("\n").filter((l) => l.trim()).map((line) => {
      const e = JSON.parse(line);
      // Two shapes: the pack file {event, at, ...} and live webhook
      // {id, type, created_at, data:{...}}. Support both.
      const data = e.data || e;
      return {
        gateway: data.gateway || "",
        type: e.type || e.event || "",
        paymentId: data.payment_id || "",
        orderId: data.order_id || "",
        refundId: data.refund_id || "",
        amountPaise: rupeesToPaise(data.amount),
        at: Date.parse(e.created_at || e.at) || 0,
      };
    });
    return { kind: "webhookEvidence", rows };
  }

  const raw = parseCsv(text);
  if (!raw.length) return { kind: null, rows: [] };
  const kind = detectKind(Object.keys(raw[0]), fileName);
  if (!kind) return { kind: null, rows: [] };

  const normalisers = {
    orders: (r) => ({
      orderId: r.order_id,
      createdAt: Date.parse(r.created_at) || 0,
      totalPaise: rupeesToPaise(r.total),
      paymentMethod: r.payment_method,
      gateway: r.gateway || "",
      financialStatus: r.financial_status,
      deliveryStatus: r.delivery_status,
      deliveredAt: r.delivered_at ? Date.parse(r.delivered_at) : 0,
    }),
    // Razorpay: amounts already in paise, created_at is Unix seconds (UTC).
    razorpayPayments: (r) => ({
      paymentId: r.id,
      orderId: r.order_receipt,
      gateway: "razorpay",
      amountPaise: Math.round(Number(r.amount) || 0),
      feePaise: Math.round(Number(r.fee) || 0),
      taxPaise: Math.round(Number(r.tax) || 0),
      status: r.status === "captured" ? "captured" : "failed",
      createdAt: (Number(r.created_at) || 0) * 1000,
      source: "file",
    }),
    cashfreePayments: (r) => ({
      paymentId: r.cf_payment_id,
      orderId: r.order_id,
      gateway: "cashfree",
      amountPaise: rupeesToPaise(r.payment_amount),
      feePaise: rupeesToPaise(r.service_charge),
      taxPaise: rupeesToPaise(r.service_tax),
      status: r.payment_status === "SUCCESS" ? "captured" : "failed",
      createdAt: parseIstDateTime(r.payment_time),
      source: "file",
    }),
    refunds: (r) => ({
      refundId: r.refund_id,
      gateway: r.gateway,
      orderId: r.order_id,
      paymentId: r.payment_id,
      amountPaise: rupeesToPaise(r.amount),
      status: r.status,
      createdAt: Date.parse(r.created_at) || 0,
    }),
    chargebacks: (r) => ({
      disputeId: r.dispute_id,
      gateway: r.gateway,
      paymentId: r.payment_id,
      amountPaise: rupeesToPaise(r.amount),
      status: r.status,
      openedAt: r.opened_at,
    }),
    razorpaySettlements: (r) => ({
      settlementId: r.settlement_id,
      gateway: "razorpay",
      type: r.type, // payment | refund | adjustment
      entityId: r.entity_id,
      amountPaise: Math.round(Number(r.amount) || 0), // refunds/adjustments negative
      feePaise: Math.round(Number(r.fee) || 0),
      taxPaise: Math.round(Number(r.tax) || 0),
      date: r.settled_on,
      utr: r.utr,
    }),
    cashfreeSettlements: (r) => ({
      settlementId: r.settlement_id,
      gateway: "cashfree",
      type: r.transfer_type.toLowerCase(), // payment | refund | adjustment
      entityId: r.reference_id,
      amountPaise: rupeesToPaise(r.amount),
      feePaise: rupeesToPaise(r.service_charge),
      taxPaise: rupeesToPaise(r.service_tax),
      date: parseSlashDate(r.settlement_date),
      utr: r.utr_no,
    }),
    codRemittances: (r) => ({
      courier: r.courier,
      awb: r.awb,
      orderId: r.order_id,
      collectedPaise: rupeesToPaise(r.cod_collected),
      remittedPaise: rupeesToPaise(r.remitted_amount),
      ref: r.remittance_ref,
      date: r.remittance_date,
    }),
    bankCredits: (r) => {
      // Narration looks like NEFT/<UTR>/... or IMPS/<remittance_ref>/...
      const parts = String(r.narration).split("/");
      return {
        date: parseBankDate(r.date),
        narration: r.narration,
        creditPaise: rupeesToPaise(r.credit),
        debitPaise: rupeesToPaise(r.debit),
        ref: parts[1] || "",
      };
    },
  };

  return { kind, rows: raw.map(normalisers[kind]) };
}

// Merge parsed files into one dataset object the engine understands.
export function emptyDataset() {
  return {
    orders: [], payments: [], refunds: [], chargebacks: [],
    settlements: [], codRemittances: [], bankCredits: [], webhookEvidence: [],
  };
}

export function mergeParsed(dataset, kind, rows) {
  if (!kind) return dataset;
  if (kind === "razorpayPayments" || kind === "cashfreePayments") {
    dataset.payments = dataset.payments.concat(rows);
  } else if (kind === "razorpaySettlements" || kind === "cashfreeSettlements") {
    dataset.settlements = dataset.settlements.concat(rows);
  } else {
    dataset[kind] = rows;
  }
  return dataset;
}
