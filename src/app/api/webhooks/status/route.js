import { connection } from "next/server";
import { webhookStatus } from "@/lib/store";

export async function GET() {
  await connection(); // always fresh: data changes on import/webhooks
  return Response.json(webhookStatus());
}
