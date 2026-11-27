// The fight card: golden vs this week's challenger, built at deploy from JSON in the repo.
//   prompts/<model>/golden.json      { id, since }          the champion and when it took the title
//   prompts/<model>/trial.json       { challenger, started, decideOn, writer }
//   evals/*-decision.json            golden's record: every reader-test decision
//   evals/<date>.json (schema 2)     report.fightCard: both prompts on the same unseen articles
// A number nobody measured is shown as "–", never guessed.
import fs from "node:fs";
import path from "node:path";
import { promptName } from "./util.js";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const readJSON = (root, rel, fallback = null) => {
  const p = path.join(root, rel);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : fallback;
};
const readText = (root, rel) => {
  const p = path.join(root, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : null;
};
const DAY = 864e5;
export const daysBetween = (from, to) => Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / DAY));

// Everything the card shows, from repo files only. today: YYYY-MM-DD (the build date).
export function fightData(root, model, today) {
  const golden = readJSON(root, `prompts/${model}/golden.json`);
  const trial = readJSON(root, `prompts/${model}/trial.json`);
  const active = readJSON(root, `prompts/${model}/active.json`, []);
  const challengerId = active[0] || null;
  const evalsDir = path.join(root, "evals");
  const files = fs.existsSync(evalsDir) ? fs.readdirSync(evalsDir).sort() : [];

  // Golden's record: decisions where it was the golden prompt.
  const decisions = files.filter((f) => /^\d{4}-\d{2}-\d{2}-decision\.json$/.test(f)).map((f) => readJSON(root, `evals/${f}`));
  const bouts = decisions
    .filter((d) => d && (d.golden === golden.id || d.challenger === golden.id))
    .map((d) => ({ date: d.date, golden: d.golden, challenger: d.challenger, outcome: d.outcome, reason: d.reason }));
  const defences = bouts.filter((b) => b.golden === golden.id && b.outcome !== "win");

  // Scores: the newest weekly report that measured this challenger next to golden.
  const reports = files.filter((f) => /^\d{4}-\d{2}-\d{2}(-run\d+)?\.json$/.test(f)).reverse().map((f) => ({ f, r: readJSON(root, `evals/${f}`) }));
  const scored = reports.find(({ r }) => r?.schemaVersion === 2 && r.fightCard && r.challenger?.id === challengerId);
  const card = scored?.r.fightCard || null;
  const side = (s) => (s?.score ? { ...s.score, metAllTargets: s.targets?.passed ?? null, margins: s.targets?.margins ?? null } : null);

  return {
    built: today,
    golden: {
      id: golden.id,
      name: promptName(golden.id),
      since: golden.since || null,
      days: golden.since ? daysBetween(golden.since, today) : null,
      defences: defences.length,
      bouts,
      text: readText(root, `prompts/${model}/${golden.id}.md`),
      stats: side(card?.golden),
    },
    challenger: challengerId
      ? {
          id: challengerId,
          name: promptName(challengerId),
          started: trial?.started || null,
          decideOn: trial?.decideOn || null,
          daysLeft: trial?.decideOn ? daysBetween(today, trial.decideOn) : null,
          writer: trial?.writer || null,
          source: trial?.source || null,
          text: readText(root, `prompts/${model}/${challengerId}.md`),
          stats: side(card?.challenger),
        }
      : null,
    measured: card ? { report: `evals/${scored.f}`, articles: card.articles, writer: card.writer, judge: card.judge } : null,
  };
}

const pct = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : "–");
const num = (x) => (Number.isFinite(x) ? String(x) : "–");
const fmtDate = (d) => (d ? new Date(d + "T12:00:00Z").toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "–");

// Rows of the tale of the tape. better: which way is better, for highlighting the edge.
const ROWS = [
  { label: "Key points kept", get: (s) => s?.coverage, show: pct, better: "high" },
  { label: "Shorter than a plain summary", get: (s) => s?.compression, show: pct, better: "high" },
  { label: "Key points per word vs plain", get: (s) => s?.density, show: (x) => (Number.isFinite(x) ? `${x.toFixed(2)}×` : "–"), better: "high" },
  { label: "Made-up claims", get: (s) => s?.unsupported, show: num, better: "low" },
  { label: "AI-style phrases", get: (s) => s?.style, show: num, better: "low" },
  { label: "Em dashes", get: (s) => s?.dashes, show: num, better: "low" },
  { label: "Words, all articles", get: (s) => s?.words, show: num, better: "low" },
];

export function renderFight(data, { nav }) {
  const g = data.golden;
  const c = data.challenger;
  const tape = ROWS.map((row) => {
    const a = row.get(g.stats);
    const b = row.get(c?.stats);
    const edge = Number.isFinite(a) && Number.isFinite(b) && a !== b ? ((row.better === "high" ? a > b : a < b) ? "golden" : "challenger") : null;
    return `<div class="fc-row">
          <span class="fc-val${edge === "golden" ? " fc-edge" : ""}">${row.show(a)}</span>
          <span class="fc-label">${esc(row.label)}</span>
          <span class="fc-val${edge === "challenger" ? " fc-edge" : ""}">${row.show(b)}</span>
        </div>`;
  }).join("\n        ");

  const record = g.defences === 1 ? "1 defence" : `${g.defences} defences`;
  const measuredNote = data.measured
    ? `Both prompts on the same ${data.measured.articles} unseen articles, written by <code>${esc(data.measured.writer)}</code> and judged by <code>${esc(data.measured.judge)}</code>.`
    : "No scores this week: the two prompts weren't measured on the same articles. Numbers show as – until they are.";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Slopfree Fight Card</title>
  <meta name="description" content="This week's golden prompt and challenger, side by side: days as golden, record, and scores.">
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <meta name="theme-color" content="#34302A">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="css/styles.css">
</head>
<body class="page-fight">
  <header class="topbar">
    <a class="wordmark" href="./">slopfree<span>.ca</span></a>
    ${nav}
  </header>
  <main class="examples-main">
    <div class="wrap">
      <p class="eyebrow">Fight card</p>
      <h1 class="ex-title">${c ? `Prompt ${esc(g.name)} vs prompt ${esc(c.name)}.` : `Prompt ${esc(g.name)} holds the title.`}</h1>
      <p class="small">${c ? `Readers decide${c.decideOn ? ` on ${fmtDate(c.decideOn)}` : ""}. <a href="./#quiz">Take the quiz</a> to vote with your reading.` : "No challenger this week."}</p>
    </div>
    <div class="wrap fc">
      <div class="fc-corners">
        <section class="fc-corner fc-golden" aria-label="Golden">
          <p class="fc-tag">Champion</p>
          <h2>Prompt ${esc(g.name)}</h2>
          <p class="fc-days"><strong data-since="${esc(g.since || "")}">${g.days ?? "–"}</strong> day${g.days === 1 ? "" : "s"} as golden</p>
          <p class="fc-meta">${g.since ? `Golden since ${fmtDate(g.since)}` : "–"} · ${record}</p>
        </section>
        <div class="fc-vs" aria-hidden="true">vs</div>
        <section class="fc-corner fc-challenger" aria-label="Challenger">
          <p class="fc-tag">Challenger</p>
          <h2>${c ? `Prompt ${esc(c.name)}` : "–"}</h2>
          <p class="fc-days"><strong data-until="${esc(c?.decideOn || "")}">${c?.daysLeft ?? "–"}</strong> day${c?.daysLeft === 1 ? "" : "s"} until the decision</p>
          <p class="fc-meta">${c?.started ? `In the ring since ${fmtDate(c.started)}` : "–"}</p>
        </section>
      </div>

      <div class="fc-tape" role="table" aria-label="Tale of the tape">
        <div class="fc-row fc-head"><span>Prompt ${esc(g.name)}</span><span class="fc-label">Tale of the tape</span><span>${c ? `Prompt ${esc(c.name)}` : "–"}</span></div>
        ${tape}
      </div>
      <p class="small">${measuredNote} Gold marks the better number.</p>

      <div class="fc-prompts">
        <details class="fc-prompt"><summary>Prompt ${esc(g.name)}, the golden prompt</summary><pre><code>${esc(g.text)}</code></pre></details>
        ${c ? `<details class="fc-prompt"><summary>Prompt ${esc(c.name)}, the challenger</summary><pre><code>${esc(c.text)}</code></pre></details>` : ""}
      </div>

      ${g.bouts.length ? `<h2 class="fc-h">Golden's record</h2>
      <ul class="fc-bouts">
        ${g.bouts.map((b) => `<li><span>${fmtDate(b.date)}</span> vs prompt ${esc(promptName(b.challenger))}: ${esc(b.outcome === "win" ? "lost the title" : b.outcome === "thin" ? "kept the title (not enough answers)" : "kept the title")}</li>`).join("\n        ")}
      </ul>` : ""}
    </div>
  </main>
  <footer class="footer">
    <span class="made">Proudly made in Canada <span class="leaf" role="img" aria-label="maple leaf">🍁</span> Contains natural and artificial intelligence.</span>
    <span>Code MIT · content CC BY-SA 4.0 from Wikipedia</span>
    <a href="https://github.com/mvpete/slopfree-ca">GitHub</a>
  </footer>
  <script>
    // Day counts tick over without a redeploy.
    (function () {
      var today = new Date(); today = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
      var days = function (a, b) { return Math.max(0, Math.floor((b - a) / 864e5)); };
      document.querySelectorAll("[data-since]").forEach(function (el) { var d = Date.parse(el.dataset.since); if (d) el.textContent = days(d, today); });
      document.querySelectorAll("[data-until]").forEach(function (el) { var d = Date.parse(el.dataset.until); if (d) el.textContent = days(today, d); });
    })();
  </script>
</body>
</html>
`;
}
