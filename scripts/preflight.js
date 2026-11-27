// Check that a weekly run can go ahead, for a fraction of a cent: config, prices, the week's estimated
// cost against the cap, one tiny request to every model it would use, moderation, and Wikipedia.
//
//   node scripts/preflight.js                 this week's writer (picked from today's date)
//   node scripts/preflight.js --all-writers   every writer, so either week's pick is covered
import { loadConfig } from "./lib/config.js";
import { createContext } from "./lib/eval.js";
import { preflight } from "./lib/preflight.js";

const all = process.argv.includes("--all-writers");
const base = loadConfig();
const names = all ? base.writerPool.map((w) => w.name) : [base.writer.name];
let failed = false;
let spent = 0;
for (const name of names) {
  process.env.WRITER = name;
  const cfg = loadConfig();
  const ctx = createContext(cfg);
  const r = await preflight(ctx);
  spent += ctx.budget.usd;
  console.log(`\n${name} writes (${cfg.writer.model}), judged by ${cfg.writer.judge.model}: ${r.ok ? "OK" : "FAILED"}`);
  for (const p of r.pings) console.log(`  ${p.ok ? "ok  " : "FAIL"} ${p.model} (${p.job})${p.ms ? ` ${p.ms} ms` : ""}${p.error ? `: ${p.error}` : ""}`);
  console.log(`  week estimate: $${r.estimate.total.toFixed(2)} of $${cfg.budget.maxUsd.toFixed(2)}`);
  for (const p of r.problems) console.log(`  problem: ${p}`);
  failed ||= !r.ok;
}
console.log(`\nPreflight ${failed ? "FAILED" : "passed"}. Spent $${spent.toFixed(4)}.`);
process.exitCode = failed ? 1 : 0;
