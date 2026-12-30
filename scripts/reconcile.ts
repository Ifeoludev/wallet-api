// Checks that the books balance. Read-only, safe to run any time.
import { pool } from "../src/db";
import { reconcile } from "../src/reconcile";

const checks = await reconcile(pool);
for (const check of checks) {
  console.log(`${check.passed ? "PASS" : "FAIL"}: ${check.name}`);
  if (!check.passed) console.log("   examples:", check.problems);
}

const failed = checks.filter((c) => !c.passed).length;
console.log(failed === 0 ? "\nBooks balance." : `\n${failed} check(s) FAILED.`);
await pool.end();
process.exit(failed === 0 ? 0 : 1);
