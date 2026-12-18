// Regenerate output/exceptions.csv from the bundled demo data using the
// same engine the app uses. Run: npm run generate:exceptions
import fs from "node:fs";
import path from "node:path";
import { loadDemoDataset } from "../src/lib/store.js";
import { reconcile, exceptionsToCsv } from "../src/lib/reconcile.js";

const result = reconcile(loadDemoDataset());
const outDir = path.join(process.cwd(), "output");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "exceptions.csv"), exceptionsToCsv(result.exceptions));
console.log(`Wrote output/exceptions.csv: ${result.exceptions.length} exceptions, month ${result.month}, tiesOut=${result.summary.tiesOut}`);
