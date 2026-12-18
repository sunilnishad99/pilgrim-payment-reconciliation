import { parseFile, emptyDataset, mergeParsed } from "@/lib/parse";
import { setDataset, loadDemoDataset } from "@/lib/store";

// POST /api/import
//  - multipart form with files[]  -> parse each file (detected by header row,
//    not file name), replace the current dataset, re-run reconciliation.
//  - JSON { "demo": true }        -> load the bundled November 2026 data.
export async function POST(request) {
  const contentType = request.headers.get("content-type") || "";

  if (contentType.includes("application/json")) {
    const body = await request.json().catch(() => ({}));
    if (body.demo) {
      const { result, savedToDb } = await setDataset(loadDemoDataset(), "November 2026 demo data");
      return Response.json({
        ok: true, source: "November 2026 demo data", savedToDb,
        month: result.month, exceptions: result.summary.exceptionsCount,
        tiesOut: result.summary.tiesOut,
      });
    }
    return Response.json({ ok: false, error: "Send files or { demo: true }" }, { status: 400 });
  }

  const form = await request.formData();
  const files = form.getAll("files").filter((f) => f && typeof f.text === "function");
  if (!files.length) {
    return Response.json({ ok: false, error: "No files uploaded" }, { status: 400 });
  }

  const dataset = emptyDataset();
  const report = [];
  for (const file of files) {
    const text = await file.text();
    const { kind, rows } = parseFile(file.name, text);
    mergeParsed(dataset, kind, rows);
    report.push({ file: file.name, kind: kind || "unrecognised", rows: rows.length });
  }
  if (!dataset.orders.length) {
    return Response.json(
      { ok: false, error: "No store orders file found in the upload", report },
      { status: 400 }
    );
  }

  const { result, savedToDb } = await setDataset(dataset, "Uploaded files");
  return Response.json({
    ok: true, source: "Uploaded files", savedToDb, report,
    month: result.month, exceptions: result.summary.exceptionsCount,
    tiesOut: result.summary.tiesOut,
  });
}
