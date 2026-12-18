# Payment Reconciliation

A finance tool that proves, for one month of an online store:

- every order was paid,
- every rupee reached the bank,
- every refund reached the customer,

and lists every exception where that is not true, with the amount at stake.

Built with Next.js (JavaScript), React, Tailwind CSS and PostgreSQL.

## Run it

```bash
npm install
npm run dev        # http://localhost:3000
```

No setup needed for the demo: if `DATABASE_URL` is not set, the app loads the
bundled November 2026 data from `data/demo/` and keeps state in memory.

For production:

```bash
npm run build
npm start
```

## Environment variables

| Variable | Needed? | Meaning |
|---|---|---|
| `DATABASE_URL` | Optional | PostgreSQL connection string. When set, imported data, exceptions and webhook events are stored in real tables and survive restarts. When missing, demo/in-memory mode is used. |
| `WEBHOOK_SECRET` | Optional | Secret used to verify gateway webhook signatures. Defaults to `pilgrim-demo-secret` for the demo — set a real one in production. |

Secrets are read from environment variables only, never committed.

## Seed / regenerate output

```bash
npm run seed                  # load November data (into Postgres if DATABASE_URL is set)
npm run generate:exceptions   # rewrite output/exceptions.csv from the engine
```

## How to use

1. Open the dashboard. November 2026 demo data is loaded by default.
2. KPI cards show expected, received in bank, COD in transit, and exceptions.
3. The bridge table walks from expected money to bank credits, step by step.
4. Filter exceptions by type or search by order/payment ID.
5. **Download exceptions.csv** exports `issue_type,order_id,payment_id,amount,explanation`.
6. **Upload CSV files** imports a new month. Files are recognised by their
   header columns, not their names, so next month's exports work as-is.
   Upload store orders, both gateways' payments and settlements, refunds,
   chargebacks, COD remittances, bank statement, and optionally
   `webhook_events.jsonl`.

## API

| Route | What it does |
|---|---|
| `POST /api/import` | Multipart `files[]` upload, or JSON `{ "demo": true }` |
| `GET /api/summary` | Totals, bridge, exception counts by type, webhook stats |
| `GET /api/exceptions?type=&search=` | Exception list with filters |
| `GET /api/exceptions/export` | `exceptions.csv` download |
| `POST /api/webhooks/gateway` | Signed gateway webhooks (see below) |
| `GET /api/webhooks/status` | Webhook counters |

## Webhooks

The gateway signs each event:

```
X-Signature: hex(HMAC_SHA256(secret, raw_request_body))
X-Event-Id:  evt_...
```

- Bad signature → `401`, nothing is recorded as a payment.
- Duplicate event ID → `200`, processed exactly once (idempotent).
- Out-of-order delivery → a captured payment is final; a late `failed`
  event never downgrades it.

Test with the emitter from the challenge pack:

```bash
python3 webhook_emitter.py \
  --url http://localhost:3000/api/webhooks/gateway \
  --secret pilgrim-demo-secret
```

Expected: 3,740 requests delivered, 3,739 accepted (120 duplicates ignored),
1 forged event rejected, and the dashboard webhook counters show it.

## Project structure

```
src/lib/parse.js       file formats -> one normalised shape (paise, epoch ms)
src/lib/reconcile.js   the reconciliation rules (pure function, no IDs hardcoded)
src/lib/store.js       PostgreSQL or in-memory storage + webhook state
src/app/api/...        API routes
src/app/page.js        dashboard
data/demo/             November 2026 demo files
output/exceptions.csv  generated exceptions for November
```
