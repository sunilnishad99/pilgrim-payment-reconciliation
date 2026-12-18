import { connection } from "next/server";
import { getResult, webhookStatus } from "@/lib/store";

export async function GET() {
  await connection(); // always fresh: data changes on import/webhooks
  const { result, source, importedAt } = await getResult();
  return Response.json({
    month: result.month,
    cutoff: result.cutoff,
    settlementCutoff: result.settlementCutoff,
    source,
    importedAt,
    summary: result.summary,
    bridge: result.bridge,
    byType: result.byType,
    watchlist: result.watchlist,
    webhooks: webhookStatus(),
  });
}
