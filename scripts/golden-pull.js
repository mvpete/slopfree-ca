// Weekly reader-test decision. Runs before weekly-topics.js in the same job.
//
// Data comes from the scoring API (SLOPFREE_API_URL + SLOPFREE_EXPORT_TOKEN),
// or from a local file (ANSWERS_FILE) for testing.
import fs from "node:fs";
import path from "node:path";
import { loadConfig, ROOT } from "./lib/config.js";
import { readJSON, writeJSON, readGolden, writeLoser } from "./lib/store.js";
import { decide } from "./lib/decide.js";
import { today, pct, promptName, questionId } from "./lib/util.js";

const cfg = loadConfig();
const model = cfg.model;
const date = today();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const active = readJSON(`prompts/${model}/active.json`, []);
const golden = readGolden(model);
const cacheDir = path.join(ROOT, ".cache");
fs.mkdirSync(cacheDir, { recursive: true });

function finish(summary) {
  fs.writeFileSync(path.join(cacheDir, "decision.json"), JSON.stringify(summary, null, 2));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `decision=${summary.outcome}\n`);
  log(summary.title);
}

if (!active.length) {
  finish({ outcome: "none", title: "No challenger to decide", body: "" });
  process.exit(0);
}
const challenger = active[0];

// A trial runs until its decideOn date (trial.json). Before then, nothing is decided or replaced.
const trial = readJSON(`prompts/${model}/trial.json`, null);
if (trial && trial.challenger === challenger && trial.decideOn && date < trial.decideOn) {
  finish({ outcome: "running", title: `Trial of prompt ${promptName(challenger)} runs until ${trial.decideOn}`, body: "" });
  process.exit(0);
}

async function loadRows() {
  if (process.env.ANSWERS_FILE) return JSON.parse(fs.readFileSync(process.env.ANSWERS_FILE, "utf8")).rows;
  const api = process.env.SLOPFREE_API_URL;
  if (!api) {
    log("SLOPFREE_API_URL not set: no reader data, so this week counts as thin");
    return [];
  }
  const res = await fetch(`${api.replace(/\/$/, "")}/v1/export?model=${encodeURIComponent(model)}`, {
    headers: { Authorization: `Bearer ${process.env.SLOPFREE_EXPORT_TOKEN || ""}` },
  });
  if (!res.ok) throw new Error(`Export failed: ${res.status} ${await res.text()}`); // fail the job; don't lose a trial to an outage
  return (await res.json()).rows;
}

// Answers to replaced questions don't count: only answers from trial.countFrom on.
const countFrom = trial?.challenger === challenger ? trial.countFrom : null;
const rows = (await loadRows()).filter((r) => (r.prompt_id === golden.id || r.prompt_id === challenger) && (!countFrom || r.created_at >= countFrom));

// Answer key from the repo, so a client can't mark its own answers correct.
const key = {};
const qids = {};
for (const slug of new Set(rows.map((r) => r.slug))) {
  const p = readJSON(`content/articles/${slug}/points.json`, null);
  if (p?.question) {
    key[slug] = p.question.answer;
    qids[slug] = questionId(p.question);
  }
}

const snapshot = `data/answers-${date}.json`;
writeJSON(snapshot, { date, model, golden: golden.id, challenger, rows });

const seed = `${date}:${golden.id}:${challenger}`;
const result = decide(rows, { golden: golden.id, challenger, key, qids, seed });
writeJSON(`evals/${date}-decision.json`, { date, model, golden: golden.id, challenger, seed, snapshot, ...result });

const n = result.numbers;
const table = `| | Answers | Accuracy |
|---|---|---|
| Golden, prompt ${promptName(golden.id)} | ${n.answers.golden} | ${pct(n.accuracy.golden)} |
| Challenger, prompt ${promptName(challenger)} | ${n.answers.challenger} | ${pct(n.accuracy.challenger)} |

${n.all ? `Quizzes: ${n.quizzes}. Chance it was faster: ${pct(n.all.pFaster)}. Chance accuracy fell more than 10 points: ${pct(n.all.pClearlyWorse)}.` : "No answers for both prompts yet."}`;

// How hard the quizzes felt (one rating per quiz).
const ratings = {};
for (const s of new Set(rows.map((r) => r.session_id))) {
  const r = rows.find((x) => x.session_id === s)?.rating;
  if (r) ratings[r] = (ratings[r] || 0) + 1;
}
const ratingLine = Object.keys(ratings).length
  ? `Quiz difficulty: ${["too_hard", "too_easy", "good"].map((k) => `${(ratings[k] || 0)} ${k.replace("_", " ")}`).join(", ")}.`
  : "Quiz difficulty: no ratings.";

const challengerText = fs.readFileSync(path.join(ROOT, `prompts/${model}/${challenger}.md`), "utf8").trim();
let title;
if (result.outcome === "win") {
  writeLoser(model, { id: golden.id, date, stage: `reader test (replaced by prompt ${promptName(challenger)})`, reason: result.reason, table, prompt: golden.text, report: `evals/${date}-decision.json`, models: { writer: cfg.writerModel, judge: cfg.judgeModel } });
  fs.rmSync(path.join(ROOT, `prompts/${model}/${golden.id}.md`));
  writeJSON(`prompts/${model}/golden.json`, { id: challenger, since: date }); // since: for the fight card's days count
  title = `Prompt ${promptName(challenger)} is the new golden prompt`;
} else {
  writeLoser(model, { id: challenger, date, stage: "reader test", reason: result.reason, table, prompt: challengerText, report: `evals/${date}-decision.json`, models: { writer: cfg.writerModel, judge: cfg.judgeModel } });
  fs.rmSync(path.join(ROOT, `prompts/${model}/${challenger}.md`));
  title = `Prompt ${promptName(challenger)} lost the reader test; prompt ${promptName(golden.id)} stays golden`;
}
writeJSON(`prompts/${model}/active.json`, []);
fs.rmSync(path.join(ROOT, `prompts/${model}/trial.json`), { force: true });

finish({
  outcome: result.outcome,
  title,
  body: `### Reader test: ${title}\n\n${result.reason}\n\n${table}\n\n${ratingLine}\n\nData: \`${snapshot}\`. Decision: \`evals/${date}-decision.json\`.\n`,
});
