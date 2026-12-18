import { getResult } from "@/lib/store";

// GET /api/exceptions?type=DUPLICATE_PAYMENT&search=PG100986
export async function GET(request) {
  const { result } = await getResult();
  const params = new URL(request.url).searchParams;
  const type = params.get("type") || "";
  const search = (params.get("search") || "").toLowerCase();

  let rows = result.exceptions;
  if (type) rows = rows.filter((e) => e.issueType === type);
  if (search) {
    rows = rows.filter((e) =>
      [e.issueType, e.orderId, e.paymentId, e.explanation]
        .join(" ").toLowerCase().includes(search)
    );
  }
  return Response.json({ count: rows.length, exceptions: rows, byType: result.byType });
}
