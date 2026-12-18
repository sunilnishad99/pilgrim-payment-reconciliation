# BUILD_LOG — Payment Reconciliation

## The problem, in my own words

An online beauty brand takes about 5,000 orders a month. Customers pay by UPI
or card through two gateways, or cash on delivery. The money does not arrive
in one clean stream: gateways settle 1–2 days later after taking fees and GST,
refunds and chargebacks are deducted from those batches, and couriers remit
COD cash about a week later, sometimes short.

The finance team has to prove every order was paid, every rupee reached the
bank, and every refund reached the customer. Today they do it in spreadsheets
at month end, so problems surface weeks late.

I designed this for that finance person. They open one page and see: how much
should have come in, how much reached the bank, how much is still in transit,
and a clear list of every exception with the order, the amount, and why the
system thinks something is wrong.

## How the system works

```
 CSV files (store, 2 gateways, settlements, COD, bank, webhooks)
        |
        v
 parse.js  ---- normalise: money -> paise, time -> epoch ms, dates -> IST
        |
        v
 reconcile.js ---- pure rules engine: dataset in, exceptions + bridge out
        |
        v
 store.js ---- PostgreSQL if DATABASE_URL is set, else in-memory + demo data
        |
        v
 Next.js API routes ---- /api/summary, /api/exceptions, /api/import,
        |                /api/exceptions/export, /api/webhooks/gateway
        v
 React + Tailwind dashboard (KPI cards, money bridge, exception table)
```

Gateway webhooks arrive at `POST /api/webhooks/gateway`. The signature is
verified on the raw body before anything is trusted. Duplicate event IDs are
processed once. A captured payment is final, so a late "failed" event cannot
downgrade it.

## Key decisions

**Money in paise, as integers.** Razorpay files are already in paise, the
others are in rupees. I convert everything to integer paise at import time so
adding thousands of rows never creates floating-point paisa errors. The
November bridge ties out to the bank to the exact paisa.

**Rules, not hardcoded answers.** Every exception type is a rule over the
data (for example: "COD order delivered, no remittance, delivery + 10 days
is on or before the cutoff"). Nothing is matched by specific IDs, so next
month's files run through the same code. Files are recognised by their header
columns, not their file names.

**Cutoff decides missing vs in transit.** Settlement, COD and bank files run
to 9 December. A COD order is only "missing" after the courier's 10-day
window; before that it is in transit (163 orders, ₹185,327.35). A payment is
only "not settled" after its normal lag (Razorpay +2 days, Cashfree +1 day).

**Webhook captures count as payment evidence.** This was the biggest trap.
The Razorpay payments export is a UTC calendar month, so 22 captures from the
first hours of 1 November IST are missing from the file. They exist in the
webhook events and in settlements. If I had trusted only the payments file,
22 paid orders would look unpaid. The engine merges webhook captures into the
payment list.

**Negative settlement batches are not exceptions.** Four batches contain only
refunds/chargebacks, so their net is negative and no bank credit exists. The
gateway carries that forward. My first version flagged them as missing bank
credits; checking the actual batches showed why that was wrong.

**PostgreSQL with a demo fallback.** With `DATABASE_URL` set, data lives in
real tables (orders, payments, refunds, chargebacks, settlements,
cod_remittances, bank_credits, webhook_events, exceptions). Without it, the
app loads the bundled November data in memory so a reviewer can open the live
link with zero setup.

**JavaScript, not TypeScript.** I know React and JavaScript well; keeping the
code in plain JavaScript means I can explain and change every part live.

## Cases handled

51 exceptions across 11 types for November:

- 4 duplicate payments not refunded (4 more duplicates were refunded — resolved, excluded)
- 5 orders marked paid where the only payment attempt failed
- 5 payments captured short of the order total
- 6 orphan captures with no store order
- 7 captures never settled
- 4 failed refunds where the customer is still owed money
- 3 chargebacks deducted from settlements
- 5 COD remittances short, 10 COD remittances missing past the 10-day window
- 1 whole settlement batch (₹79,720.43) never reached the bank
- 1 bank credit ₹250 short of its settlement batch

Things I checked that are **not** exceptions, so the tool does not cry wolf:
failed attempt followed by success (192 orders), refunded duplicates, COD
still inside its window, a won chargeback that was correctly not deducted,
₹0 replacement orders, December captures that belong to next month, and
unrelated bank debits (salary, GST, ads).

Two lost chargebacks opened after the cutoff (₹2,545.75) are shown as a
watchlist, because they will be deducted in a later settlement.

The totals bridge walks from ₹5,480,521.05 expected to ₹5,084,720.13 in the
bank, with every step explained.

## What did not work / where I corrected course

- My first engine run produced 55 exceptions. The 4 extra were the negative
  settlement batches described above. Fixing that rule brought it to 51 and
  made the bridge tie out exactly.
- I first assumed the payments files were complete. The numbers did not add
  up until I found the UTC export window issue and used webhook captures as
  evidence.
- Static prerendering in Next.js made the summary API stale; I marked those
  routes to always run at request time so imports and webhook counters show
  immediately.

## What is missing or fragile

- One dataset at a time: importing a new month replaces the old one. A real
  finance team would want month history and side-by-side comparison.
- No login or roles. Anyone with the link can import files. Fine for a demo,
  not for real finance data.
- Webhook payment state is kept per server process when no database is
  configured; with PostgreSQL it is stored in `webhook_events`.
- The engine assumes the same file shapes as the pack. A new gateway would
  need a new parser in `parse.js` (the engine itself would not change).
- Next: scheduled daily import, email/Slack alert when a settlement batch
  misses the bank, and a per-order timeline view.

## Rough running cost

Free tiers cover this: Vercel for hosting, Neon/Supabase free PostgreSQL.
No paid APIs are used. The only "integration" is receiving signed webhooks,
which costs nothing. Real cost at this scale: ₹0/month.
