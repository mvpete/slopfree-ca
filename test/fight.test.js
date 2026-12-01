// The fight card reads only repo JSON, and shows "–" for anything not measured.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fightData, renderFight, daysBetween } from "../scripts/lib/fight.js";

function root({ report = null } = {}) {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "slopfree-fight-"));
  const w = (rel, v) => {
    fs.mkdirSync(path.dirname(path.join(r, rel)), { recursive: true });
    fs.writeFileSync(path.join(r, rel), typeof v === "string" ? v : JSON.stringify(v));
  };
  w("prompts/openai/golden.json", { id: "p-0001", since: "2026-11-20" });
  w("prompts/openai/p-0001.md", "Golden text.");
  w("prompts/openai/p-0006.md", "Challenger text.");
  w("prompts/openai/active.json", ["p-0006"]);
  w("prompts/openai/trial.json", { challenger: "p-0006", started: "2026-11-27", decideOn: "2026-12-04", writer: "gpt" });
  w("evals/2026-11-27-decision.json", { date: "2026-11-27", golden: "p-0001", challenger: "p-0002", outcome: "thin" });
  if (report) w("evals/2026-12-04.json", report);
  return r;
}

test("days as golden, days to the decision, and the record come from the repo", () => {
  const d = fightData(root(), "openai", "2026-11-28");
  assert.equal(d.golden.days, 8);
  assert.equal(d.challenger.daysLeft, 6);
  assert.equal(d.golden.defences, 1);
  assert.equal(d.challenger.name, "6");
  assert.equal(daysBetween("2026-12-05", "2026-12-04"), 0, "never negative");
});

test("no shared measurement: every score is a dash", () => {
  const d = fightData(root(), "openai", "2026-11-28");
  assert.equal(d.golden.stats, null);
  assert.equal(d.challenger.stats, null);
  const html = renderFight(d, { nav: "<nav></nav>" });
  const vals = [...html.matchAll(/class="fc-val[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1]);
  assert.deepEqual(vals.slice(0, 2), ["8", "0"], "days as golden: golden vs challenger");
  assert.ok(vals.length >= 12 && vals.slice(2).every((v) => v === "–"), vals.join(" "));
  assert.match(html, /No scores this week/);
  assert.doesNotMatch(html, /until the decision/, "no countdown");
});

test("with a weekly report that measured both: real numbers, and the better one marked", () => {
  const score = (o) => ({ n: 6, coverage: 0.8, compression: 0.2, density: 1.3, unsupported: 0, style: 1, dashes: 0, words: 900, ...o });
  const report = {
    schemaVersion: 2,
    challenger: { id: "p-0006" },
    fightCard: { articles: 6, writer: "gpt", judge: "claude-sonnet-5-5", golden: { score: score({ coverage: 0.7 }), targets: { passed: false } }, challenger: { score: score({ coverage: 0.85 }), targets: { passed: true } } },
  };
  const d = fightData(root({ report }), "openai", "2026-12-04");
  assert.equal(d.golden.stats.coverage, 0.7);
  assert.equal(d.challenger.stats.coverage, 0.85);
  const html = renderFight(d, { nav: "" });
  assert.match(html, /<span class="fc-val">70%<\/span>\s*<span class="fc-label">Key points kept<\/span>\s*<span class="fc-val fc-edge">85%<\/span>/);
});

test("a report about a different challenger isn't shown", () => {
  const report = { schemaVersion: 2, challenger: { id: "p-0009" }, fightCard: { articles: 6, golden: { score: { coverage: 1 } }, challenger: { score: { coverage: 1 } } } };
  const d = fightData(root({ report }), "openai", "2026-12-04");
  assert.equal(d.challenger.stats, null);
});
