// Storage layer.
//
// Two modes, same code path above this file:
//  - DATABASE_URL set  -> PostgreSQL (real tables, survives restarts).
//  - DATABASE_URL missing -> in-memory + bundled November demo data, so the
//    app still runs for a quick demo with zero setup.
//
// Dataset tables keep a few searchable columns plus the full normalised row
// as JSONB. That keeps the schema simple while the engine works on the same
// object shape in both modes.

import fs from "node:fs";
import path from "node:path";
import { parseFile, emptyDataset, mergeParsed } from "./parse.js";
import { reconcile } from "./reconcile.js";

export const DEMO_WEBHOOK_SECRET = "pilgrim-demo-secret";

const state = globalThis.__reconState || (globalThis.__reconState = {
  dataset: null,
  source: "",
  importedAt: null,
  result: null,
  webhook: freshWebhookState(),
});

function freshWebhookState() {
  return {
    received: 0, processed: 0, duplicates: 0, rejected: 0,
    seenEventIds: new Set(),
    paymentState: new Map(), // paymentId -> "captured" | "failed"
    refundState: new Map(),  // refundId -> "processed" | "failed"
  };
}

// ---------- PostgreSQL (optional) ----------

let pool = null;
function getPool() {
  if (!process.env.DATABASE_URL) return null;
  if (!pool) {
    // Lazy require-style import keeps `pg` out of the bundle when unused.
    pool = import("pg").then(({ default: pg }) => new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
    }));
  }
  return pool;
}

const DATASET_TABLES = {
  orders: "orders", payments: "payments", refunds: "refunds",
  chargebacks: "chargebacks", settlements: "settlements",
  codRemittances: "cod_remittances", bankCredits: "bank_credits",
  webhookEvidence: "webhook_evidence",
};

async function ensureSchema(db) {
  for (const table of Object.values(DATASET_TABLES)) {
    await db.query(`CREATE TABLE IF NOT EXISTS ${table} (
      id SERIAL PRIMARY KEY, ref TEXT, order_id TEXT,
      amount_paise BIGINT, status TEXT, data JSONB NOT NULL)`);
  }
  await db.query(`CREATE TABLE IF NOT EXISTS exceptions (
    id SERIAL PRIMARY KEY, issue_type TEXT, order_id TEXT, payment_id TEXT,
    amount_paise BIGINT, explanation TEXT)`);
  await db.query(`CREATE TABLE IF NOT EXISTS webhook_events (
    event_id TEXT PRIMARY KEY, type TEXT, payment_id TEXT, order_id TEXT,
    amount_paise BIGINT, data JSONB, received_at TIMESTAMPTZ DEFAULT now())`);
  await db.query(`CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY, value JSONB)`);
}

function rowRef(key, r) {
  return r.orderId || r.paymentId || r.refundId || r.disputeId || r.settlementId || r.awb || r.ref || "";
}
function rowAmount(r) {
  return r.totalPaise ?? r.amountPaise ?? r.collectedPaise ?? r.creditPaise ?? 0;
}

async function saveToDb(dataset, result) {
  const poolPromise = getPool();
  if (!poolPromise) return false;
  const db = await poolPromise;
  await ensureSchema(db);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    for (const [key, table] of Object.entries(DATASET_TABLES)) {
      await client.query(`TRUNCATE ${table}`);
      const rows = dataset[key] || [];
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        const values = [];
        const params = [];
        chunk.forEach((r, j) => {
          const base = j * 5;
          values.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5})`);
          params.push(rowRef(key, r), r.orderId || "", rowAmount(r), r.status || r.type || "", JSON.stringify(r));
        });
        await client.query(
          `INSERT INTO ${table} (ref, order_id, amount_paise, status, data) VALUES ${values.join(",")}`,
          params
        );
      }
    }
    await client.query("TRUNCATE exceptions");
    for (const e of result.exceptions) {
      await client.query(
        "INSERT INTO exceptions (issue_type, order_id, payment_id, amount_paise, explanation) VALUES ($1,$2,$3,$4,$5)",
        [e.issueType, e.orderId, e.paymentId, e.amountPaise, e.explanation]
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function loadFromDb() {
  const poolPromise = getPool();
  if (!poolPromise) return null;
  const db = await poolPromise;
  await ensureSchema(db);
  const dataset = emptyDataset();
  for (const [key, table] of Object.entries(DATASET_TABLES)) {
    const { rows } = await db.query(`SELECT data FROM ${table} ORDER BY id`);
    dataset[key] = rows.map((r) => r.data);
  }
  return dataset.orders.length ? dataset : null;
}

// ---------- Demo data ----------

export function loadDemoDataset() {
  const dir = path.join(process.cwd(), "data", "demo");
  const dataset = emptyDataset();
  for (const file of fs.readdirSync(dir)) {
    const { kind, rows } = parseFile(file, fs.readFileSync(path.join(dir, file), "utf8"));
    mergeParsed(dataset, kind, rows);
  }
  return dataset;
}

// ---------- Public API used by routes ----------

export async function getDataset() {
  if (state.dataset) return state;
  try {
    const fromDb = await loadFromDb();
    if (fromDb) {
      state.dataset = fromDb;
      state.source = "PostgreSQL";
      return state;
    }
  } catch (err) {
    console.error("DB load failed, falling back to demo data:", err.message);
  }
  state.dataset = loadDemoDataset();
  state.source = "November 2026 demo data";
  state.importedAt = new Date().toISOString();
  return state;
}

export async function setDataset(dataset, source) {
  state.dataset = dataset;
  state.source = source;
  state.importedAt = new Date().toISOString();
  state.result = reconcile(dataset);
  state.webhook = freshWebhookState();
  let savedToDb = false;
  try {
    savedToDb = await saveToDb(dataset, state.result);
    if (savedToDb) await resetWebhookDb();
  } catch (err) {
    console.error("DB save failed:", err.message);
  }
  return { result: state.result, savedToDb };
}

export async function getResult() {
  await getDataset();
  if (!state.result) state.result = reconcile(state.dataset);
  return { ...state, result: state.result };
}

// ---------- Webhooks ----------

async function resetWebhookDb() {
  const poolPromise = getPool();
  if (!poolPromise) return;
  const db = await poolPromise;
  await ensureSchema(db);
  await db.query("TRUNCATE webhook_events");
  await db.query("DELETE FROM app_state WHERE key = 'webhook_stats'");
}

async function persistWebhookStats() {
  const poolPromise = getPool();
  if (!poolPromise) return;
  try {
    const db = await poolPromise;
    await ensureSchema(db);
    const { received, processed, duplicates, rejected } = state.webhook;
    await db.query(
      `INSERT INTO app_state (key, value) VALUES ('webhook_stats', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify({ received, processed, duplicates, rejected })]
    );
  } catch (err) {
    console.error("webhook stats persist failed:", err.message);
  }
}

// Apply one verified webhook event. Returns "processed" or "duplicate".
// State machine rule: captured/processed is final. A late "failed" event for
// the same payment must never downgrade it (out-of-order delivery).
export async function applyWebhookEvent(event) {
  const wh = state.webhook;
  wh.received++;

  let duplicate = wh.seenEventIds.has(event.id);
  const poolPromise = getPool();
  if (poolPromise) {
    try {
      const db = await poolPromise;
      await ensureSchema(db);
      const { rowCount } = await db.query(
        `INSERT INTO webhook_events (event_id, type, payment_id, order_id, amount_paise, data)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_id) DO NOTHING`,
        [event.id, event.type, event.data.payment_id || "", event.data.order_id || "",
         Math.round((event.data.amount || 0) * 100), JSON.stringify(event)]
      );
      duplicate = rowCount === 0;
    } catch (err) {
      console.error("webhook DB insert failed:", err.message);
    }
  }
  if (duplicate) {
    wh.duplicates++;
    await persistWebhookStats();
    return "duplicate";
  }
  wh.seenEventIds.add(event.id);
  wh.processed++;

  const { payment_id: paymentId, refund_id: refundId } = event.data;
  if (event.type === "payment.captured") {
    wh.paymentState.set(paymentId, "captured");
    // New capture evidence can clear exceptions (e.g. paid-but-failed).
    await getDataset();
    const known = state.dataset.payments.some((p) => p.paymentId === paymentId)
      || state.dataset.webhookEvidence.some((e) => e.paymentId === paymentId && e.type === "payment.captured");
    if (!known) {
      state.dataset.webhookEvidence.push({
        gateway: event.data.gateway || "", type: event.type, paymentId,
        orderId: event.data.order_id || "", refundId: "",
        amountPaise: Math.round((event.data.amount || 0) * 100),
        at: Date.parse(event.created_at) || Date.now(),
      });
      state.result = null; // recompute on next read
    }
  } else if (event.type === "payment.failed") {
    if (wh.paymentState.get(paymentId) !== "captured") wh.paymentState.set(paymentId, "failed");
  } else if (event.type === "refund.processed") {
    if (refundId) wh.refundState.set(refundId, "processed");
  } else if (event.type === "refund.failed") {
    if (refundId && wh.refundState.get(refundId) !== "processed") wh.refundState.set(refundId, "failed");
  }

  await persistWebhookStats();
  return "processed";
}

export async function recordRejectedWebhook() {
  state.webhook.received++;
  state.webhook.rejected++;
  await persistWebhookStats();
}

export function webhookStatus() {
  const wh = state.webhook;
  const payments = [...wh.paymentState.values()];
  const refunds = [...wh.refundState.values()];
  return {
    received: wh.received,
    processed: wh.processed,
    duplicatesIgnored: wh.duplicates,
    rejected: wh.rejected,
    paymentsCaptured: payments.filter((s) => s === "captured").length,
    paymentsFailed: payments.filter((s) => s === "failed").length,
    refundsProcessed: refunds.filter((s) => s === "processed").length,
    refundsFailed: refunds.filter((s) => s === "failed").length,
    secretHint: process.env.WEBHOOK_SECRET
      ? "Secret is set via WEBHOOK_SECRET environment variable."
      : `Demo secret: ${DEMO_WEBHOOK_SECRET} (set WEBHOOK_SECRET in production)`,
    endpoint: "/api/webhooks/gateway",
  };
}
