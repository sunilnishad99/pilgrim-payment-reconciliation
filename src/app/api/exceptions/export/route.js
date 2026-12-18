import { connection } from "next/server";
import { getResult } from "@/lib/store";
import { exceptionsToCsv } from "@/lib/reconcile";

// GET /api/exceptions/export -> exceptions.csv download
export async function GET() {
  await connection(); // always fresh: data changes on import/webhooks
  const { result } = await getResult();
  return new Response(exceptionsToCsv(result.exceptions), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="exceptions.csv"',
    },
  });
}
