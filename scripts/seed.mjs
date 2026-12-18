// Seed the November demo data.
//  - With DATABASE_URL set: writes all tables + exceptions to PostgreSQL.
//  - Without it: just runs the engine and prints the result (demo mode).
// Run: npm run seed
import { loadDemoDataset, setDataset } from "../src/lib/store.js";

const dataset = loadDemoDataset();
const { result, savedToDb } = await setDataset(dataset, "November 2026 demo data (seed)");
console.log(`Month ${result.month}, cutoff ${result.cutoff}`);
console.log(`Orders: ${result.summary.ordersCount}, exceptions: ${result.summary.exceptionsCount}`);
console.log(`Expected Rs ${result.summary.expectedPaise / 100}, received Rs ${result.summary.receivedPaise / 100}, tiesOut=${result.summary.tiesOut}`);
console.log(savedToDb ? "Saved to PostgreSQL." : "DATABASE_URL not set: nothing saved, app will use demo mode.");
process.exit(0);
