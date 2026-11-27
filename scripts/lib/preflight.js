// Preflight: everything that can be checked before a cent goes on the real work.
//   1. config: every model this run uses has a price, and the targets are there
//   2. cost: the whole week's plan (scripts/lib/estimate.js) fits the cap, with the safety margin
//   3. models: one tiny request to each model this run uses, plus moderation (never from the cache)
//   4. Wikipedia: one article can be picked
// Fractions of a cent in all. If anything fails, the run stops before spending on the real work.
import { weekPlan } from "./estimate.js";

export async function preflight(ctx) {
  const { cfg, llm, wiki, log } = ctx;
  const w = cfg.writer;
  const problems = [];
  const models = [
    { job: "writer", ...w },
    { job: "judge", ...w.judge },
    { job: "screen judge", ...w.screenJudge },
    { job: "answer key", ...w.keyPoints },
    { job: "drafter", ...cfg.drafter },
    { job: "quiz questions", ...cfg.questions },
  ];

  // 1. config
  for (const m of models) if (!cfg.budget.prices[m.model]) problems.push(`No price for ${m.model} (${m.job}) in slopfree.config.json budget.prices.`);
  if (!cfg.targets) problems.push("slopfree.config.json has no targets.");

  // 2. cost: one complete path (search, screening, one finalist through both stages, golden for the
  // fight card, quiz content) must fit. Extra finalists only run if their own estimate fits.
  const plan = weekPlan({ ...cfg, search: { ...cfg.search, finalists: 1 } }, { drafts: 1 });
  const safety = cfg.budget.safety ?? 1;
  if (plan.total * safety > cfg.budget.maxUsd)
    problems.push(`The week's plan is estimated at $${plan.total.toFixed(2)} (x${safety} safety = $${(plan.total * safety).toFixed(2)}), over the $${cfg.budget.maxUsd.toFixed(2)} cap. Use fewer articles or candidates, or raise budget.maxUsd.`);

  // A config or cost problem is found for free: don't spend even the pings.
  if (problems.length) {
    log(`PREFLIGHT FAILED:\n- ${problems.join("\n- ")}`);
    return { ok: false, problems, pings: [], estimate: { total: Math.round(plan.total * 1000) / 1000, lines: plan.lines } };
  }

  // 3. models, one tiny request each, never answered from the cache
  const pings = [];
  const seen = new Set();
  for (const m of models) {
    const key = `${m.model}|${m.effort ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t0 = Date.now();
    try {
      await llm.chat({ model: m.model, effort: m.effort ?? null, role: "ping", user: "Reply with the single word OK.", maxTokens: 64, nocache: true });
      pings.push({ model: m.model, job: m.job, ok: true, ms: Date.now() - t0 });
    } catch (e) {
      // Running out of a 64-token allowance still proves the model answers and bills.
      const ok = /ran out of output tokens/.test(e.message);
      pings.push({ model: m.model, job: m.job, ok, ms: Date.now() - t0, error: ok ? undefined : e.message });
      if (!ok) problems.push(`${m.model} (${m.job}) failed: ${e.message}`);
    }
  }
  if (cfg.publication?.moderation) {
    try {
      await llm.moderate("Preflight check.", { nocache: true });
      pings.push({ model: "moderation", job: "publication check", ok: true });
    } catch (e) {
      pings.push({ model: "moderation", job: "publication check", ok: false, error: e.message });
      problems.push(`Moderation failed: ${e.message}`);
    }
  }

  // 4. Wikipedia
  try {
    await wiki.pickArticles(1, { minWords: cfg.articles.minWords, maxWords: cfg.articles.maxWords, exclude: new Set() });
  } catch (e) {
    problems.push(`Wikipedia failed: ${e.message}`);
  }

  const result = { ok: problems.length === 0, problems, pings, estimate: { total: Math.round(plan.total * 1000) / 1000, lines: plan.lines } };
  log(result.ok ? `preflight passed: ${pings.length} models answer; week estimated at $${plan.total.toFixed(2)} of $${cfg.budget.maxUsd.toFixed(2)}` : `PREFLIGHT FAILED:\n- ${problems.join("\n- ")}`);
  return result;
}
