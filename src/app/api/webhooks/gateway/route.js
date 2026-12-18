import crypto from "node:crypto";
import { applyWebhookEvent, recordRejectedWebhook, DEMO_WEBHOOK_SECRET } from "@/lib/store";

// POST /api/webhooks/gateway
//
// The gateway signs every event: X-Signature = hex(HMAC_SHA256(secret, raw body)).
// We verify the signature on the RAW body before trusting anything in it.
//  - Bad signature      -> 401, nothing is recorded as a payment.
//  - Duplicate event id -> 200 (so the gateway stops retrying), processed once.
//  - Out of order       -> captured is final; a late "failed" never downgrades it.
export async function POST(request) {
  const rawBody = await request.text();
  const signature = request.headers.get("x-signature") || "";
  const secret = process.env.WEBHOOK_SECRET || DEMO_WEBHOOK_SECRET;

  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  const valid = given.length === wanted.length && crypto.timingSafeEqual(given, wanted);

  if (!valid) {
    await recordRejectedWebhook();
    return Response.json({ ok: false, error: "Invalid signature" }, { status: 401 });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return Response.json({ ok: false, error: "Malformed JSON" }, { status: 400 });
  }
  if (!event.id || !event.type || !event.data) {
    return Response.json({ ok: false, error: "Missing id/type/data" }, { status: 400 });
  }

  const outcome = await applyWebhookEvent(event);
  return Response.json({ ok: true, outcome });
}
