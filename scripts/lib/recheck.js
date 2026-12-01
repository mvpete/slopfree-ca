// Re-check a v2 weekly report: recompute the challenger's targets from its stored raw judgments,
// against the criteria stored in the report (not today's config), and check the repo matches.
// repo: { json(rel), exists(rel), text(rel) } reading the checkout being verified.
import { measure, qualify } from "./qualify.js";

export function recheckV2(f, report, repo) {
  const errs = [];
  const targets = report.config?.targets;
  if (!targets) return [`${f}: no targets recorded`];
  const model = report.model;
  if (report.outcome === "challenger" || report.outcome === "pending") {
    const c = report.challenger;
    const chosen = (report.candidates || []).find((x) => x.selected);
    if (!c || !chosen) return [`${f}: outcome ${report.outcome} but no selected candidate`];
    const stage = chosen.confirm ? "confirm" : chosen.full ? "full" : "screen";
    if (stage !== "screen") {
      const set = stage === "confirm" ? report.articles.confirm : report.articles.search;
      const plains = set.map((a) => ({ slug: a.slug, ...a.plain }));
      const again = qualify(measure(chosen[stage].runs, plains), targets);
      if (again.passed !== c.metAllTargets) errs.push(`${f}: challenger says metAllTargets=${c.metAllTargets}, the stored judgments give ${again.passed}`);
      if (JSON.stringify(again.margins) !== JSON.stringify(c.targets.margins)) errs.push(`${f}: challenger margins don't match the stored judgments`);
    }
    if (chosen.prompt !== c.prompt) errs.push(`${f}: challenger prompt differs from the selected candidate`);
  }
  if (report.outcome === "challenger") {
    const c = report.challenger;
    if (!repo.json(`prompts/${model}/active.json`).includes(c.id)) errs.push(`${f}: challenger ${c.id} is not in active.json`);
    if (!repo.exists(`prompts/${model}/${c.id}.md`)) errs.push(`${f}: prompts/${model}/${c.id}.md is missing`);
    else if (repo.text(`prompts/${model}/${c.id}.md`).trim() !== c.prompt.trim()) errs.push(`${f}: prompt file text differs from the report`);
  }
  if (report.outcome === "pending" && repo.json(`prompts/${model}/active.json`).length) errs.push(`${f}: a pending run must not activate a challenger`);
  if (report.usd > (report.config?.budget?.maxUsd ?? Infinity) + 0.1) errs.push(`${f}: spent $${report.usd}, over the cap`);
  return errs;
}
