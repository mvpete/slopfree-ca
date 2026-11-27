// Weekly search: pick this week's challenger for the reader test.
//
//   node scripts/weekly-topics.js            real run (needs OPENAI_API_KEY and ANTHROPIC_API_KEY)
//   DRY_RUN=1 SLOPFREE_ROOT=/tmp/x node scripts/weekly-topics.js
//
// One writer per run, picked from the date (cfg.writerPick); the other model family judges it.
//   1. Pool: community submissions, then last run's unpicked candidates, then the drafter fills the
//      rest (one call, only if the pool is short).
//   2. Search set: answer keys, the plain summary, graded.
//   3. Screen every candidate on cfg.articles.screen articles with the cheap judge, rank them
//      (scripts/lib/qualify.js rank(), against cfg.screening).
//   4. Finalists, best first: graded by the main judge on the whole search set, then on unseen
//      articles. The first to meet every target (cfg.targets) on both is the challenger.
//   5. If none does, the best finalist goes forward anyway. Targets are goals, not gates: every miss
//      and its distance is recorded and shown in the PR. Readers decide.
//   6. Publication checks (cfg.publication) on every summary readers will see; golden graded on the
//      unseen articles for the fight card only (never used to pick).
// Every stage's cost is estimated first and skipped if it won't fit the budget. A skipped stage
// never means no challenger: the best candidate measured so far goes forward.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { loadConfig, configSnapshot, ROOT, REPO } from "./lib/config.js";
import { createContext, prepareArticles, runPrompt, rejudge, addQuestions, BudgetExceeded } from "./lib/eval.js";
import { readGolden, readJSON, nextPromptId, existingSlugs, writeJSON, writeText, writeLoser } from "./lib/store.js";
import { measure, qualify, objectiveScore, rank, reasonOf } from "./lib/qualify.js";
import { planCost, stages } from "./lib/estimate.js";
import { publicationChecks } from "./lib/publish.js";
import { preflight } from "./lib/preflight.js";
import { PROMPTS, describeCriteria } from "./lib/tasks.js";
import { spendLine } from "./lib/llm.js";
import { today, pct, promptName, QUEUE_NAME } from "./lib/util.js";

const date = process.env.RUN_DATE || today();
const cfg = loadConfig({ seed: date }); // the writer is picked from the run date
// Everything this run pays for is kept here: model replies and article picks. A rerun on the same
// day (after a crash, a cancel or a provider outage) replays them for free and only pays for the rest.
const runDir = path.join(ROOT, ".cache", `weekly-${date}`);
fs.mkdirSync(runDir, { recursive: true });
const ctx = createContext(cfg, { cacheFile: path.join(runDir, "calls.jsonl"), spendFile: path.join(runDir, "spend.json") });
const { tasks, log, budget } = ctx;
const model = cfg.model;
const writer = cfg.writer;
const evalsDir = path.join(ROOT, "evals");

// Never overwrite an existing report: a second run on the same day gets its own file.
let reportName = date;
for (let k = 2; fs.existsSync(path.join(evalsDir, `${reportName}.json`)); k++) reportName = `${date}-run${k}`;
const reportPath = `evals/${reportName}.json`;

const golden = readGolden(model);
const commit = (() => {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try { return execSync("git rev-parse HEAD", { cwd: REPO, encoding: "utf8" }).trim(); } catch { return null; }
})();
const sdk = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(REPO, "node_modules/@anthropic-ai/sdk/package.json"), "utf8")).version; } catch { return null; }
})();

log(`golden ${golden.id}; writer ${writer.name} (${writer.model}), judged by ${writer.judge.model}; picked ${cfg.writerPick.method}${cfg.writerPick.seed ? ` from ${cfg.writerPick.seed}` : ""}${cfg.dryRun ? " (dry run)" : ""}`);

const report = {
  schemaVersion: 2,
  kind: "weekly",
  date,
  model,
  config: configSnapshot(cfg),
  prompts: PROMPTS,
  code: { commit, anthropicSdk: sdk },
  writer,
  writerPick: cfg.writerPick,
  golden: { id: golden.id },
  articles: { search: [], confirm: [] },
  candidates: [],
  estimates: [],
  skipped: [],
  outcome: "none",
};

// ---- budget ---------------------------------------------------------------------------------------

const prices = cfg.budget.prices;
const safety = cfg.budget.safety ?? 1.2;
const words = (set) => (set?.length ? Math.round(set.reduce((a, x) => a + x.source.words, 0) / set.length) : 2400);
// Stages an earlier run today already started: their paid calls replay free from the cache, so a
// rerun doesn't re-estimate them. Anything new they need is still stopped by the check before each call.
const stagesFile = path.join(runDir, "stages.json");
const started = new Set(fs.existsSync(stagesFile) ? JSON.parse(fs.readFileSync(stagesFile, "utf8")) : []);
// Estimate a stage; skip it (and record why) if it won't fit what's left.
function fits(label, plan) {
  if (started.has(label)) {
    report.estimates.push({ label, replay: true });
    return true;
  }
  const usd = planCost(prices, plan, { observed: budget.byRole, assumed: cfg.budget.assumedOutputTokens });
  const left = budget.left;
  report.estimates.push({ label, usd: Math.round(usd * 1000) / 1000, left: Math.round(left * 1000) / 1000 });
  if (usd * safety > left) {
    report.skipped.push({ label, estimate: usd, left });
    log(`skipped ${label}: needs about $${usd.toFixed(2)}, $${left.toFixed(2)} left`);
    return false;
  }
  started.add(label);
  fs.writeFileSync(stagesFile, JSON.stringify([...started]));
  return true;
}
const scfg = { ...cfg, writers: [writer] };
// Stop on purpose, with nothing more to spend on: preflight failed, or there is nothing to compete.
class Halt extends Error {}

// ---- 1. candidate pool -----------------------------------------------------------------------------

const knownTexts = new Set(
  fs.readdirSync(path.join(ROOT, `prompts/${model}`)).filter((f) => /^p-\d+\.md$/.test(f)).map((f) => fs.readFileSync(path.join(ROOT, `prompts/${model}`, f), "utf8").trim())
);
const queueDir = path.join(ROOT, "prompts/queue");
const queue = fs.existsSync(queueDir)
  ? fs.readdirSync(queueDir).map((f) => ({ f, m: f.match(QUEUE_NAME) })).filter((x) => x.m).sort((a, b) => a.m[2].localeCompare(b.m[2]) || a.f.localeCompare(b.f)).map((x) => `prompts/queue/${x.f}`)
  : [];

// The latest earlier weekly report: its candidates that weren't picked can compete again.
function previousReport() {
  if (!fs.existsSync(evalsDir)) return null;
  // Earlier weeks only: a rerun today must build the same pool as the first run (and hit its cache).
  const f = fs.readdirSync(evalsDir).filter((x) => /^\d{4}-\d{2}-\d{2}(-run\d+)?\.json$/.test(x) && x.slice(0, 10) < date).sort().at(-1);
  return f ? { file: `evals/${f}`, report: JSON.parse(fs.readFileSync(path.join(evalsDir, f), "utf8")) } : null;
}
const prev = cfg.search.reuse ? previousReport() : null;
function reusable(p) {
  if (!p) return [];
  const r = p.report;
  const list = r.schemaVersion === 2
    ? (r.candidates || []).filter((c) => !c.selected).map((c) => ({ prompt: c.prompt, idea: c.idea, from: { report: p.file, candidate: c.n, distance: c.full?.targets?.distance ?? c.screen?.ranking?.distance ?? Infinity } }))
    : (r.attempts || []).filter((a) => a.prompt && !a.passed).map((a) => ({ prompt: a.prompt, idea: a.idea, from: { report: p.file, candidate: a.n, distance: a.distance ?? Infinity } }));
  return list.sort((a, b) => a.from.distance - b.from.distance);
}

// What went wrong last time, in words, for the drafter.
function feedbackFrom(p) {
  if (!p) return "";
  const r = p.report;
  if (r.schemaVersion !== 2) {
    const lost = (r.attempts || []).filter((a) => a.prompt && a.reason).slice(-8);
    return lost.length ? "EARLIER ATTEMPTS AND WHY THEY FELL SHORT:\n\n" + lost.map((a) => `${a.reason}\n${a.prompt}`).join("\n\n---\n\n") : "";
  }
  const pts = Object.fromEntries([...(r.articles?.search || []), ...(r.articles?.confirm || [])].map((a) => [a.slug, a]));
  const parts = (r.candidates || []).slice(0, 6).map((c) => {
    const st = c.full || c.screen;
    if (!st) return null;
    const missed = st.runs.flatMap((run) => run.covered.map((k, i) => (!k ? pts[run.slug]?.points?.[i] : null)).filter(Boolean)).slice(0, 8);
    const claims = st.runs.flatMap((run) => run.unsupportedClaims || []).slice(0, 5);
    const style = st.runs.flatMap((run) => run.styleIssues || []).slice(0, 5);
    return [`Missed targets: ${st.targets.reason}`, missed.length && `Dropped important points: ${missed.map((m) => `"${m}"`).join("; ")}`, claims.length && `Made-up claims: ${claims.map((m) => `"${m}"`).join("; ")}`, style.length && `Flagged phrases: ${style.map((m) => `"${m}"`).join("; ")}`, c.prompt].filter(Boolean).join("\n");
  });
  return "EARLIER CANDIDATES AND WHAT WENT WRONG:\n\n" + parts.filter(Boolean).join("\n\n---\n\n");
}

// Article picks, saved per set so a rerun uses the same articles (and so the same cached replies).
const picksFile = (set) => path.join(runDir, `articles-${set}.json`);
const savedPicks = (set) => (fs.existsSync(picksFile(set)) ? JSON.parse(fs.readFileSync(picksFile(set), "utf8")) : null);
async function prepareSet(set, n, opts = {}) {
  const preset = savedPicks(set);
  if (preset) log(`${set}: reusing ${preset.length} saved article picks`);
  const out = await prepareArticles(ctx, n, existingSlugs(), { ...opts, preset });
  fs.writeFileSync(picksFile(set), JSON.stringify(out.map((a) => ({ slug: a.slug, source: a.source, text: a.text }))));
  return out;
}

// The losers archive: prompts/<model>/losers/<id>.md, each holding its prompt in a ```text block.
function archived() {
  const dir = path.join(ROOT, `prompts/${model}/losers`);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((x) => /^p-\d+\.md$/.test(x))
    .sort()
    .reverse()
    .map((x) => {
      const m = fs.readFileSync(path.join(dir, x), "utf8").match(/```text\n([\s\S]*?)\n```/);
      return m ? { prompt: m[1].trim(), idea: `From the losers archive (${x.replace(".md", "")})`, source: "archive", from: { archive: `prompts/${model}/losers/${x}` } } : null;
    })
    .filter((c) => c && c.prompt && !knownTexts.has(c.prompt));
}

const pool = [];
const add = (c) => {
  const text = c.prompt.trim();
  if (!text || knownTexts.has(text) || pool.some((x) => x.prompt === text)) return;
  pool.push({ ...c, prompt: text });
};
const tested = [];
for (const q of queue) {
  if (pool.length >= cfg.search.pool) break;
  add({ prompt: fs.readFileSync(path.join(ROOT, q), "utf8"), idea: `Community submission ${path.basename(q)}`, source: q });
  tested.push(q);
}
for (const c of reusable(prev)) {
  if (pool.length >= cfg.search.pool) break;
  add(c);
}

let search, confirm;
let selected = null;
let live = [];
const sortable = (c, stage, result) => ({ n: c.n, promptLength: c.promptLength, result, objective: c[stage].objective, c });
const confirmPlan = () => [...stages.keyPoints({ cfg: scfg, n: cfg.articles.confirm, words: 2400 }), ...stages.plain({ cfg: scfg, n: cfg.articles.confirm, words: 2400 })];
async function runConfirm(c) {
  if (!confirm) {
    if (!fits(`unseen set: ${cfg.articles.confirm} answer keys and plain summaries`, confirmPlan())) return false;
    confirm = await prepareSet("confirm", cfg.articles.confirm);
    report.articles.confirm = confirm.map(articleRecord);
  }
  if (!fits(`confirm candidate ${c.n}`, stages.run({ cfg: scfg, n: confirm.length, words: words(confirm), promptTokens: Math.ceil(c.promptLength / 4) }))) return false;
  const runs = await runPrompt(ctx, c.prompt, confirm);
  runsCache.get(c).confirm = runs;
  c.confirm = { judge: writer.judge.model, ...withReason(stageResult(runs, plainsOf(confirm))), runs: runs.map(keepRun) };
  log(`#${c.n} unseen articles: ${c.confirm.targets.reason}`);
  return true;
}


const runsCache = new Map(); // candidate -> { screen, full, confirm } runs

// ---- per-stage scoring ------------------------------------------------------------------------------

// Plain summaries as graded by the main judge (default) or another stored grading (e.g. "plainScreen").
const plainsOf = (set, key) => set.map((a) => ({ slug: a.slug, ...(key ? a[key] : a.plain[writer.name]) }));
const stageResult = (runs, plains) => {
  const score = measure(runs, plains);
  return {
    score,
    targets: { ...qualify(score, cfg.targets), reason: null },
    objective: objectiveScore(score, cfg.objectives),
  };
};
const withReason = (r) => ((r.targets.reason = reasonOf(r.targets)), r);
const keepRun = (r) => ({ slug: r.slug, words: r.words, dashes: r.dashes, covered: r.covered, unsupported: r.unsupported, unsupportedClaims: r.unsupportedClaims, style: r.style, styleIssues: r.styleIssues, summary: r.summary });
const articleRecord = (a) => ({ slug: a.slug, title: a.source.title, url: a.source.url, revision: a.source.revision, words: a.source.words, keyPointsModel: a.keyPointsModel, points: a.points, plain: { ...a.plain?.[writer.name], summary: a.plain?.[writer.name]?.summary } });

try {
  // ---- 0. preflight: nothing is spent on the real work unless every check passes ----
  // A rerun on a week whose budget is already spent stops here, before even the preflight pings.
  if (budget.earlier > 0) log(`earlier runs today spent $${budget.earlier.toFixed(2)} of $${cfg.budget.maxUsd.toFixed(2)}; paid calls replay free`);
  if (budget.left <= 0.01) throw new Halt(`This week's budget is spent ($${budget.usd.toFixed(2)} of $${cfg.budget.maxUsd.toFixed(2)}). Nothing more will be spent this week.`);
  report.preflight = await preflight(ctx);
  if (!report.preflight.ok) throw new Halt(`Preflight failed: ${report.preflight.problems.join(" ")}`);

  // ---- 1b. fill the pool from the drafter only if it's short (missing targets never triggers more drafting) ----
  if (pool.length < cfg.search.pool && fits("drafting", stages.draft({ cfg }))) {
    // Drafts are saved like article picks: a rerun competes the same candidates.
    const draftsFile = path.join(runDir, "drafts.json");
    const want = cfg.search.pool - pool.length;
    let drafts = fs.existsSync(draftsFile) ? JSON.parse(fs.readFileSync(draftsFile, "utf8")) : null;
    // One retry: a bad reply shouldn't cost the week its fresh candidates.
    for (let attempt = 1; !drafts && attempt <= 2; attempt++) {
      try {
        drafts = await tasks.draft({ golden: golden.text, n: want, criteria: cfg.targets, feedback: feedbackFrom(prev) });
      } catch (e) {
        if (e instanceof BudgetExceeded) throw e;
        log(`drafter failed (try ${attempt} of 2): ${e.message}`);
        report.drafterError = e.message;
      }
    }
    if (drafts) {
      fs.writeFileSync(draftsFile, JSON.stringify(drafts));
      for (const d of drafts) add({ ...d, source: "drafter" });
    }
  }

  // Content safety on the prompt text itself: flagged prompts never compete.
  async function enter(c) {
    const cand = { n: report.candidates.length + 1, prompt: c.prompt, idea: c.idea || "", source: c.source || "reused", from: c.from || null, promptLength: c.prompt.length };
    if (c.prompt.length > cfg.promptMaxChars) cand.excluded = `Too long: ${c.prompt.length} characters (limit ${cfg.promptMaxChars}).`;
    else {
      const flagged = await tasks.moderate(c.prompt).catch((e) => { if (e instanceof BudgetExceeded) throw e; return null; });
      cand.moderation = flagged === null ? "error" : flagged ? "flagged" : "clean";
      if (flagged !== false) cand.excluded = `Moderation ${cand.moderation}.`;
    }
    report.candidates.push(cand);
  }
  for (const c of pool) await enter(c);

  // Still short of a full pool (no submissions, nothing to reuse, the drafter failed, or prompts were
  // excluded)? Fill it from the losers archive, newest first: prompts that already went through the
  // eval. The week competes the most viable prompts there are; it never stops for lack of them.
  const usable = () => report.candidates.filter((c) => !c.excluded).length;
  if (usable() < cfg.search.pool) {
    for (const c of archived()) {
      if (usable() >= cfg.search.pool) break;
      if (report.candidates.some((x) => x.prompt === c.prompt)) continue;
      await enter(c);
    }
  }
  live = report.candidates.filter((c) => !c.excluded);
  log(`pool: ${live.length} candidates (${report.candidates.length - live.length} excluded)`);
  // No candidate to compete: stop before spending anything on articles.
  if (!live.length) throw new Halt("No candidates: no submission, earlier candidate, draft or archived prompt could compete (every one was excluded, or none exist).");

  // ---- 2. search set ----
  if (!fits(`search set: ${cfg.articles.search} answer keys and plain summaries`, [...stages.keyPoints({ cfg: scfg, n: cfg.articles.search, words: 2400 }), ...stages.plain({ cfg: scfg, n: cfg.articles.search, words: 2400 })]))
    throw new BudgetExceeded("Not enough budget to prepare the search set");
  search = await prepareSet("search", cfg.articles.search);
  report.articles.search = search.map(articleRecord);
  const screenSet = search.slice(0, cfg.articles.screen);
  const restSet = search.slice(cfg.articles.screen);

  // ---- 3. screen ----
  // Plain summaries re-graded by the screen judge, so style vs plain compares like with like.
  const screenPlain = await rejudge(ctx, screenSet, plainsOf(screenSet), writer.screenJudge);
  screenSet.forEach((a, i) => (a.plainScreen = screenPlain[i]));
  for (const c of live) {
    if (!fits(`screen candidate ${c.n}`, stages.run({ cfg: scfg, n: screenSet.length, words: words(screenSet), promptTokens: Math.ceil(c.promptLength / 4), screen: true }))) break;
    try {
      const runs = await runPrompt(ctx, c.prompt, screenSet, { judge: { ...writer.screenJudge, role: "screenJudge" } });
      runsCache.set(c, { screen: runs });
      const r = withReason(stageResult(runs, plainsOf(screenSet, "plainScreen")));
      const ranking = qualify(r.score, cfg.screening);
      c.screen = { judge: writer.screenJudge.model, ...r, ranking: { passed: ranking.passed, distance: ranking.distance, margins: ranking.margins, reason: reasonOf(ranking) }, runs: runs.map(keepRun) };
      log(`#${c.n} screen: ${reasonOf(ranking)}`);
    } catch (e) {
      if (e instanceof BudgetExceeded) throw e;
      c.error = e.message;
      log(`#${c.n} error: ${e.message}`);
    }
  }

  // ---- 4. finalists ----
  const screened = live.filter((c) => c.screen).map((c) => sortable(c, "screen", { passed: c.screen.ranking.passed, distance: c.screen.ranking.distance })).sort(rank);
  screened.forEach((x, i) => (x.c.screenRank = i + 1));
  const finalists = screened.slice(0, cfg.search.finalists).map((x) => x.c);

  for (const c of finalists) {
    if (!fits(`full run, candidate ${c.n}`, [...stages.rejudge({ cfg: scfg, n: screenSet.length, words: words(screenSet) }), ...stages.run({ cfg: scfg, n: restSet.length, words: words(restSet), promptTokens: Math.ceil(c.promptLength / 4) })])) break;
    try {
      const again = await rejudge(ctx, screenSet, runsCache.get(c).screen, writer.judge);
      const rest = await runPrompt(ctx, c.prompt, restSet);
      const runs = [...again, ...rest];
      runsCache.get(c).full = runs;
      c.full = { judge: writer.judge.model, ...withReason(stageResult(runs, plainsOf(search))), runs: runs.map(keepRun) };
      log(`#${c.n} full: ${c.full.targets.reason}`);
      // First to meet every target on the search set and on unseen articles wins outright.
      if (c.full.targets.passed && (await runConfirm(c)) && c.confirm.targets.passed) {
        selected = c;
        c.selectedBecause = "first finalist to meet every target on the search set and on unseen articles";
        break;
      }
    } catch (e) {
      if (e instanceof BudgetExceeded) throw e;
      c.error = e.message;
      log(`#${c.n} error: ${e.message}`);
    }
  }

} catch (e) {
  if (e instanceof Halt) {
    report.halted = e.message;
    log(e.message);
  } else {
    if (!(e instanceof BudgetExceeded)) throw e;
    report.budgetNote = e.message;
    log(e.message);
  }
}

// ---- 5. nobody met every target, or spending stopped early: the best measured candidate goes forward.
// Outside the block above on purpose: whatever stopped the search, what was already bought is used.
if (!selected) {
  const stageOf = (c) => (c.confirm ? "confirm" : c.full ? "full" : "screen");
  const best = live
    .filter((c) => c.screen)
    .map((c) => {
      const st = c[stageOf(c)];
      const t = stageOf(c) === "screen" ? qualify(st.score, cfg.targets) : st.targets;
      return sortable(c, stageOf(c), { passed: t.passed, distance: t.distance });
    })
    // Measured by the main judge beats screened only: rank full/confirm results ahead of screen ones.
    .sort((a, b) => Number(!!b.c.full) - Number(!!a.c.full) || rank(a, b))[0];
  if (best) {
    selected = best.c;
    selected.selectedBecause = report.budgetNote ? "spending stopped early; best candidate measured so far, by the deterministic ranking" : "no candidate met every target; best by the deterministic ranking";
    if (!selected.confirm && selected.full) await runConfirm(selected).catch((e) => { if (!(e instanceof BudgetExceeded)) throw e; });
  }
}

// ---- 6. challenger, fight card, publication, quiz content ----------------------------------------

const runsBySlug = (runs) => Object.fromEntries((runs || []).map((r) => [r.slug, r]));
function writeArticles(articles, promptRuns) {
  report.contentSlugs = articles.map((a) => a.slug);
  for (const a of articles) {
    const dir = `content/articles/${a.slug}`;
    writeJSON(`${dir}/source.json`, a.source);
    writeJSON(`${dir}/points.json`, { points: a.points, key: a.key, question: a.question, keyPointsModel: a.keyPointsModel });
    if (a.plain?.[writer.name]) writeJSON(`${dir}/baseline.json`, a.plain[writer.name]);
    for (const [id, runs] of Object.entries(promptRuns)) if (runs[a.slug]) writeJSON(`${dir}/${model}/${id}.json`, runs[a.slug]);
  }
}
const upToBudget = (p, fallback) => p.catch((e) => { if (e instanceof BudgetExceeded) { log(`cut short: ${e.message}`); report.skipped.push({ label: "cut short", note: e.message }); return fallback(); } throw e; });

let autoMerge = true;
const minQuiz = cfg.articles.minQuiz ?? 5;
const want = cfg.articles.quizTarget ?? 12;
const stopped = () => !!report.budgetNote || report.skipped.some((x) => x.label === "cut short");

// The pick first, then the other measured candidates in ranked order: alternates, if the pick's
// summaries keep failing the publication check.
const order = (() => {
  if (!selected) return [];
  const stageOf = (c) => (c.confirm ? "confirm" : c.full ? "full" : "screen");
  const rest = live
    .filter((c) => c.screen && c !== selected)
    .map((c) => {
      const st = c[stageOf(c)];
      const t = stageOf(c) === "screen" ? qualify(st.score, cfg.targets) : st.targets;
      return sortable(c, stageOf(c), { passed: t.passed, distance: t.distance });
    })
    .sort((a, b) => Number(!!b.c.full) - Number(!!a.c.full) || rank(a, b))
    .map((x) => x.c);
  return [selected, ...rest].slice(0, 3);
})();

// Golden on the unseen articles: for the fight card, and the golden side of those quiz articles.
let goldenConfirm = null;
if (order.length && confirm && fits("golden on the unseen set (fight card only)", stages.run({ cfg: scfg, n: confirm.length, words: words(confirm), promptTokens: Math.ceil(golden.text.length / 4) }))) {
  goldenConfirm = await upToBudget(runPrompt(ctx, golden.text, confirm), () => null);
  if (goldenConfirm) report.golden.confirm = { judge: writer.judge.model, ...withReason(stageResult(goldenConfirm, plainsOf(confirm))), runs: goldenConfirm.map(keepRun), forFightCardOnly: true };
}

// Quiz content for one candidate. Publication checks drop any article where either summary makes
// something up, so articles are added in rounds until enough pass: the first round fills the quiz,
// later rounds top up the shortfall (twice over). Every round reuses the same saved article picks, so an
// alternate pays only for its own summaries. Each round is estimated first.
async function quizFor(cand, id) {
  const asked = [];
  const results = [];
  let checker = null;
  const gRuns = [];
  const cRuns = [];
  async function publish(articles, g, c) {
    if (!articles.length) return;
    const pub = await upToBudget(publicationChecks(ctx, articles, [{ promptId: golden.id, runs: g }, { promptId: id, runs: c }]), () => ({ passing: [], results: [] }));
    checker ||= pub.checker;
    results.push(...pub.results);
    asked.push(...(await upToBudget(addQuestions(ctx, pub.passing, [g, c]), () => pub.passing.filter((a) => a.question))));
  }
  const candConfirm = runsCache.get(cand)?.confirm;
  if (confirm && goldenConfirm && candConfirm) {
    gRuns.push(...goldenConfirm);
    cRuns.push(...candConfirm);
    await publish([...confirm], goldenConfirm, candConfirm);
  }
  for (let round = 1; round <= 3 && asked.length < want && !stopped(); round++) {
    const n = round === 1 ? Math.max(0, cfg.articles.quiz - (candConfirm ? confirm.length : 0)) : Math.max(6, (want - asked.length) * 2);
    if (!n || !fits(`quiz round ${round} for candidate ${cand.n}: ${n} articles`, stages.quiz({ cfg: scfg, n, words: 2400, promptTokens: 300 }))) break;
    const got = await upToBudget(
      (async () => {
        const more = await prepareSet(`quiz-${round}`, n, { baseline: false });
        const [g, c] = await Promise.all([runPrompt(ctx, golden.text, more, { judge: false }), runPrompt(ctx, cand.prompt, more, { judge: false })]);
        gRuns.push(...g);
        cRuns.push(...c);
        return { more, g, c };
      })(),
      () => null
    );
    if (!got) break;
    await publish(got.more, got.g, got.c);
  }
  return { asked, results, checker, gRuns, cRuns };
}

const id = order.length ? nextPromptId(model) : null;
report.alternates = [];
let quizDone = null;
for (const [k, cand] of order.entries()) {
  if (k > 0 && stopped()) break; // money or a provider stopped us: an alternate wouldn't fare better
  const q = await quizFor(cand, id);
  quizDone = { cand, ...q };
  if (q.asked.length >= minQuiz) break;
  report.alternates.push({ candidate: cand.n, published: q.asked.length, why: `Only ${q.asked.length} quiz articles passed the publication check (needs ${minQuiz}).` });
  log(`#${cand.n}: only ${q.asked.length} quiz articles passed the publication check${k + 1 < order.length && !stopped() ? "; trying the next candidate" : ""}`);
}

if (quizDone) {
  selected = quizDone.cand;
  for (const c of report.candidates) delete c.selected;
  selected.selected = true;
  if (report.alternates.length) selected.selectedBecause += `; the higher-ranked pick${report.alternates.length > 1 ? "s" : ""} couldn't get enough quiz articles past the publication check`;
  report.outcome = "challenger";
  const final = selected.confirm || selected.full || selected.screen;
  report.challenger = {
    id,
    candidate: selected.n,
    prompt: selected.prompt,
    idea: selected.idea,
    source: selected.source,
    from: selected.from,
    selectedBecause: selected.selectedBecause,
    measuredOn: selected.confirm ? "unseen articles" : selected.full ? "search set" : "screening articles only",
    metAllTargets: final.targets.passed,
    targets: final.targets,
    score: final.score,
  };
  report.fightCard = {
    articles: confirm ? confirm.length : 0,
    writer: writer.name,
    judge: writer.judge.model,
    golden: report.golden.confirm ? { score: report.golden.confirm.score, targets: report.golden.confirm.targets } : null,
    challenger: selected.confirm ? { score: selected.confirm.score, targets: selected.confirm.targets } : null,
  };
  const { asked, results, checker, gRuns, cRuns } = quizDone;
  report.publication = { rules: cfg.publication, checker: checker?.model, results, published: asked.map((a) => a.slug), wanted: want };

  // Activate only with enough quiz content: the quiz serves an article only if it has both prompts'
  // summaries, so a challenger without content would empty the quiz for everyone.
  if (asked.length >= minQuiz) {
    writeArticles(asked, { [golden.id]: runsBySlug(gRuns), [id]: runsBySlug(cRuns) });
    writeText(`prompts/${model}/${id}.md`, selected.prompt);
    writeJSON(`prompts/${model}/active.json`, [id]);
    const decideOn = new Date(Date.parse(date) + 7 * 864e5).toISOString().slice(0, 10);
    writeJSON(`prompts/${model}/trial.json`, { challenger: id, started: date, decideOn, writer: writer.name, source: reportPath });
  } else {
    // Picked, but not ready: nothing is activated or published. A rerun today replays every paid call
    // from the cache and finishes the quiz content.
    report.outcome = "pending";
    report.challenger.pending = `Only ${asked.length} of the ${minQuiz} quiz articles needed are ready${report.budgetNote ? ` (${report.budgetNote})` : ""}. Rerun to finish: paid work is replayed free.`;
    autoMerge = false;
    writeJSON(`prompts/${model}/active.json`, []);
  }
} else {
  writeJSON(`prompts/${model}/active.json`, []);
}

// Closest unpicked candidates get a loser file (new ones only: reused prompts have one already).
// Only once the week is settled: a pending run will be rerun, and must see the same pool.
const settled = report.outcome === "challenger";
const ordered = (settled ? report.candidates : []).filter((c) => !c.selected && !c.excluded && c.screen && !c.from).sort((a, b) => (a.screenRank ?? 99) - (b.screenRank ?? 99)).slice(0, 3);
let nextId = Number(nextPromptId(model).slice(2));
for (const c of ordered) {
  const st = c.full || c.screen;
  c.loserId = "p-" + String(nextId++).padStart(4, "0");
  const t = st.targets;
  const table = `| Measured on | Key points kept | Shorter than plain | Unsupported | Em dashes | AI-style (plain) |\n|---|---|---|---|---|---|\n| ${st.score.n} articles (${c.full ? "full" : "screen"}) | ${pct(st.score.coverage)} | ${pct(st.score.compression)} | ${st.score.unsupported} | ${st.score.dashes} | ${st.score.style} (${st.score.plainStyle ?? "n/a"}) |`;
  writeLoser(model, { id: c.loserId, date, by: c.source?.startsWith("prompts/queue/") ? path.basename(c.source, ".md").match(QUEUE_NAME)?.[1] : null, stage: `eval (${c.full ? "full" : "screen"})`, reason: `Not picked. ${t.reason || reasonOf(t)}`, table, prompt: c.prompt, report: reportPath, models: { writer: writer.model, judge: c.full ? writer.judge.model : writer.screenJudge.model } });
}
if (settled) for (const q of tested) fs.rmSync(path.join(ROOT, q), { force: true });

report.usd = Math.round(budget.usd * 1000) / 1000; // this week's total, earlier runs included
report.usdEarlierRuns = Math.round(budget.earlier * 1000) / 1000;
report.cachedCalls = budget.cached;
report.byModel = budget.byModel;
report.byRole = budget.byRole;
report.autoMerge = autoMerge;
writeJSON(reportPath, report);

// ---- 7. PR text ---------------------------------------------------------------------------------------

const fmtMargin = (key, m) => {
  if (!m || m.margin === null) return "n/a";
  const isShare = key === "keyPointCoverage" || key === "compression";
  const have = isShare ? pct(m.have) : m.have;
  const need = isShare ? pct(m.need) : m.need;
  const gap = isShare ? `${m.margin >= 0 ? "+" : ""}${(m.margin * 100).toFixed(1)} pts` : `${m.margin >= 0 ? "+" : ""}${m.margin}`;
  return `${m.margin >= 0 ? "✓" : "✗"} ${have} (target ${key === "keyPointCoverage" || key === "compression" ? "≥" : "≤"} ${need}, ${gap})`;
};
const LABEL = { keyPointCoverage: "Key points kept", compression: "Shorter than plain", unsupported: "Unsupported claims", emDashes: "Em dashes", style: "AI-style phrases" };
const targetsTable = (t) => Object.entries(t.margins).map(([k, m]) => `| ${LABEL[k] || k} | ${fmtMargin(k, m)} |`).join("\n");

const title = report.outcome === "pending"
  ? `Weekly eval ${date}: challenger picked but not ready (rerun to finish)`
  : selected
  ? `Weekly eval ${date}: challenger prompt ${promptName(report.challenger.id)}${report.challenger.metAllTargets ? "" : " (misses some targets)"}`
  : `Weekly eval ${date}: no challenger (${report.halted ? report.halted.split(":")[0].toLowerCase() : report.budgetNote ? "stopped: " + report.budgetNote : "no candidates"})`;
const decisionFile = path.join(ROOT, ".cache/decision.json");
const decision = fs.existsSync(decisionFile) ? JSON.parse(fs.readFileSync(decisionFile, "utf8")) : null;
const fullTitle = decision && decision.outcome !== "none" ? `${decision.title}. ${title}` : title;

let body = decision?.body ? decision.body + "\n" : "";
body += `## ${title}\n\n`;
if (report.halted) body += `**Stopped before spending on the search:** ${report.halted}\n\n`;
if (report.budgetNote) body += `**Stopped spending:** ${report.budgetNote}. Everything measured before that is below, and a rerun today replays it for free.\n\n`;
body += `Writer this week: **${writer.name}** (\`${writer.model}\`${writer.effort ? `, effort ${writer.effort}` : ""}), picked ${cfg.writerPick.method}${cfg.writerPick.seed ? ` from "${cfg.writerPick.seed}"` : ""}. Judged by \`${writer.judge.model}\` (screening: \`${writer.screenJudge.model}\`), answer keys by \`${writer.keyPoints.model}\`.\n\n`;
if (selected) {
  const c = report.challenger;
  if (c.pending) body += `**Not activated yet:** ${c.pending}\n\n`;
  body += `**Why this one:** ${c.selectedBecause}. Measured on ${c.measuredOn}.\n\n`;
  body += `| Target | Result |\n|---|---|\n${targetsTable(c.targets)}\n\n`;
  if (!c.metAllTargets) body += `Missed: ${c.targets.reason}\n\n`;
  body += "Readers decide whether it replaces golden. Promotion is never automatic: a win needs a maintainer to merge.\n\n";
  body += "### Challenger prompt\n\n```text\n" + c.prompt + "\n```\n\n";
  if (report.fightCard?.golden) body += `Golden on the same unseen articles (fight card only, not used to pick): ${report.fightCard.golden.targets.reason || reasonOf(report.fightCard.golden.targets)}\n\n`;
  body += `Publication checks: ${report.publication.published.length} of ${report.publication.results.length} quiz articles passed (checked by \`${report.publication.checker}\`). ${report.warning || ""}\n\n`;
}
body += `### Candidates\n\n| # | Source | Screen rank | Screen: kept / shorter / unsupported | Full: kept / shorter / unsupported |\n|---|---|---|---|---|\n`;
for (const c of report.candidates) {
  const s = c.screen?.score;
  const f = c.full?.score;
  const cell = (x) => (x ? `${pct(x.coverage)} / ${pct(x.compression)} / ${x.unsupported}` : "–");
  body += `| ${c.n}${c.selected ? " ★" : ""} | ${c.source === "reused" ? `reused from ${c.from?.report}` : c.source} | ${c.excluded ? c.excluded : c.screenRank ?? "–"} | ${cell(s)} | ${cell(f)} |\n`;
}
body += `\nTargets: ${describeCriteria(cfg.targets).replace(/\n/g, "; ")}.\n\n`;
if (report.skipped.length) body += `Skipped to stay in budget: ${report.skipped.map((s) => s.label).join("; ")}.\n\n`;
body += `Cost: $${budget.usd.toFixed(2)} of $${cfg.budget.maxUsd.toFixed(2)} (${spendLine(budget)}). Full log: \`${reportPath}\`.\n`;

const cacheDir = path.join(ROOT, ".cache");
fs.mkdirSync(cacheDir, { recursive: true });
const bodyPath = path.join(cacheDir, "pr-body.md");
fs.writeFileSync(bodyPath, body);
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, [`date=${date}`, `title=${fullTitle}`, `body_path=${bodyPath}`, `outcome=${report.outcome}`, `auto_merge=${autoMerge}`].join("\n") + "\n");
}
log(`${fullTitle}. Spent $${budget.usd.toFixed(2)}.`);
