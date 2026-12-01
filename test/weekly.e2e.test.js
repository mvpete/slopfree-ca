// End-to-end tests of the weekly search, fully offline: the real pipeline code with fake model
// clients (they charge the budget like real ones) and a fake Wikipedia. No network, no spending.
//
// The rule these tests hold the pipeline to: if everything works there is a challenger. The only
// ways to end without one are running out of budget before anything is measured, or a real failure
// (a provider down, nothing to compete). And money already spent is never thrown away: a run that
// stops partway keeps what it bought, and a rerun replays it for free.
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import { makeRoot, runWeekly, checkout, rerunFrom, read, exists } from "./helpers/weekly-root.js";
import { measure, qualify } from "../scripts/lib/qualify.js";
import { recheckV2 } from "../scripts/lib/recheck.js";
import { fakeKind } from "../scripts/lib/fake.js";
import path from "node:path";

const repoOf = (root) => ({ json: (rel) => read(root, rel), exists: (rel) => exists(root, rel), text: (rel) => fs.readFileSync(path.join(root, rel), "utf8") });

const CAP = 2;
const OVERSHOOT = 0.05; // the cap can only be passed by one reply running longer than expected

function assertChallenger(root, r) {
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.outcome, "challenger", r.log);
  const c = r.report.challenger;
  assert.ok(c?.id && c.prompt, "challenger recorded");
  assert.equal(read(root, "prompts/openai/active.json")[0], c.id, "challenger is active");
  assert.ok(exists(root, `prompts/openai/${c.id}.md`), "challenger prompt file written");
  const trial = read(root, "prompts/openai/trial.json");
  assert.equal(trial.challenger, c.id);
  assert.equal(trial.writer, r.report.writer.name);
  assert.ok(r.report.publication.published.length >= 5, "enough quiz content to run a trial");
  return c;
}

test("everything works: a challenger that meets every target, within budget", () => {
  const root = makeRoot();
  const r = runWeekly(root);
  const c = assertChallenger(root, r);
  assert.equal(c.metAllTargets, true);
  assert.equal(c.measuredOn, "unseen articles");
  assert.equal(r.report.preflight.ok, true);
  assert.ok(r.report.usd > 0 && r.report.usd <= CAP);
  // Fight card: both prompts measured on the same unseen articles.
  assert.ok(r.report.fightCard.golden?.score && r.report.fightCard.challenger?.score);
  assert.equal(r.report.fightCard.articles, r.report.articles.confirm.length);
});

test("nothing meets the targets: the best candidate still goes forward, with its misses reported", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_QUALITY: "none" });
  const c = assertChallenger(root, r);
  assert.equal(c.metAllTargets, false);
  assert.match(c.selectedBecause, /best by the deterministic ranking/);
  assert.ok(c.targets.failures.some((f) => f.check === "keyPointCoverage"), "the coverage miss is recorded");
  assert.ok(c.targets.margins.keyPointCoverage.margin < 0, "with its distance from the target");
  assert.match(fs.readFileSync(r.outputs.body_path, "utf8"), /Missed:/, "the PR lists the misses");
});

test("the stored numbers re-check: every recorded result can be recomputed from the saved judgments", () => {
  const root = makeRoot();
  const r = runWeekly(root);
  const rep = r.report;
  const chosen = rep.candidates.find((c) => c.selected);
  const plains = rep.articles.confirm.map((a) => ({ slug: a.slug, ...a.plain }));
  const again = qualify(measure(chosen.confirm.runs, plains), rep.config.targets);
  assert.equal(again.passed, chosen.confirm.targets.passed);
  assert.deepEqual(again.margins, chosen.confirm.targets.margins);
});

test("a provider goes down mid-run: spending stops, the pick is kept, nothing half-done is published", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_DOWN_AFTER: "68" });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.outcome, "pending");
  assert.match(r.report.budgetNote, /down/);
  assert.ok(r.report.challenger?.prompt, "the best candidate measured so far is picked");
  assert.deepEqual(read(root, "prompts/openai/active.json"), [], "but not activated without quiz content");
  assert.equal(r.outputs.auto_merge, "false");
});

test("...and a rerun once it's back finishes the job without paying twice", () => {
  const root = makeRoot();
  const snap = checkout(root);
  const normal = runWeekly(makeRoot()).report.usd;
  const a = runWeekly(root, { FAKE_DOWN_AFTER: "68" });
  rerunFrom(root, snap);
  const b = runWeekly(root);
  assertChallenger(root, b);
  assert.ok(b.report.cachedCalls > 50, "paid calls were replayed");
  assert.ok(b.report.usd <= normal + 0.05, `the week cost about one run ($${b.report.usd} vs $${normal})`);
});

test("a provider is down before the run: preflight stops it and nothing is spent", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_DOWN_AFTER: "0" });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.outcome, "none");
  assert.match(r.report.halted, /Preflight failed/);
  assert.equal(r.report.usd, 0);
  assert.equal(r.report.articles.search.length, 0);
});

test("a plan that can't fit the cap is refused for free", () => {
  const root = makeRoot();
  const r = runWeekly(root, { MAX_USD: "0.5" });
  assert.equal(r.outputs.outcome, "none");
  assert.match(r.report.halted, /over the \$0\.50 cap/);
  assert.equal(r.report.usd, 0, "not even the pings");
});

test("replies cost far more than estimated: spending stops at the cap", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_COST_SCALE: "8" });
  assert.equal(r.status, 0, r.log);
  assert.ok(r.report.usd <= CAP + OVERSHOOT, `spent $${r.report.usd}`);
  assert.ok(["challenger", "pending"].includes(r.outputs.outcome), "what was bought is kept");
});

test("...and a rerun of a spent week spends nothing more", () => {
  const root = makeRoot();
  const snap = checkout(root);
  const a = runWeekly(root, { FAKE_COST_SCALE: "8" });
  rerunFrom(root, snap);
  const b = runWeekly(root, { FAKE_COST_SCALE: "8" });
  assert.ok(b.report.usd <= a.report.usd + 0.001, `first $${a.report.usd}, week total after rerun $${b.report.usd}`);
});

test("replies cost a bit more than estimated: the run adapts and still finishes", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_COST_SCALE: "3" });
  assertChallenger(root, r);
  assert.ok(r.report.usd <= CAP + OVERSHOOT);
});

test("a clean run, rerun from the same checkout: same pick, almost nothing paid again", () => {
  const root = makeRoot();
  const snap = checkout(root);
  const a = runWeekly(root);
  rerunFrom(root, snap);
  const b = runWeekly(root);
  assertChallenger(root, b);
  assert.equal(b.report.challenger.prompt, a.report.challenger.prompt);
  assert.ok(b.report.usd - a.report.usd < 0.05, `the rerun cost $${(b.report.usd - a.report.usd).toFixed(3)} (only the preflight pings)`);
});

test("the drafter breaks and nothing is queued: the losers archive competes, and one wins", () => {
  const root = makeRoot({ losers: ["Archived one: lead with the answer and keep every fact.", "Archived two: plain words, short sentences, nothing made up."] });
  const r = runWeekly(root, { FAKE_DRAFTER: "broken", FAKE_QUALITY: "all" });
  const c = assertChallenger(root, r);
  assert.equal(c.source, "archive");
  assert.ok(r.report.drafterError, "the drafter failure is recorded");
  assert.equal(r.report.candidates.filter((x) => x.source === "archive").length, 2);
});

test("the drafter works but the pool is short: the archive tops it up", () => {
  const root = makeRoot({ losers: ["Archived one: lead with the answer and keep every fact."] });
  const r = runWeekly(root, { POOL: "12" });
  assertChallenger(root, r);
  assert.ok(r.report.candidates.length >= 12 || r.report.candidates.some((x) => x.source === "archive"));
});

test("no prompt exists anywhere (empty archive, broken drafter): a real stop, nothing spent on articles", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_DRAFTER: "broken" });
  assert.equal(r.outputs.outcome, "none");
  assert.match(r.report.halted, /No candidates/);
  assert.equal(r.report.articles.search.length, 0, "no articles were paid for");
  assert.ok(r.report.usd < 0.05);
});

test("every available prompt is flagged, archive included: a real stop (safety is mandatory)", () => {
  const root = makeRoot({ losers: ["Archived prompt."] });
  const r = runWeekly(root, { FAKE_FLAG: "prompts" });
  assert.equal(r.outputs.outcome, "none");
  assert.ok(r.report.candidates.length > 0 && r.report.candidates.every((c) => c.excluded));
  assert.equal(r.report.articles.search.length, 0);
});

test("the drafter breaks but there are submissions: they compete and one wins", () => {
  const root = makeRoot({ queue: ["Submitted prompt one: lead with the answer, keep every fact.", "Submitted prompt two: short sentences, plain words, nothing made up."] });
  const r = runWeekly(root, { FAKE_DRAFTER: "broken" });
  const c = assertChallenger(root, r);
  assert.match(c.source, /prompts\/queue\//);
  assert.ok(!exists(root, "prompts/queue/tester0-2026-11-20.md"), "tested submissions leave the queue");
});

test("every prompt is flagged by moderation: none compete, nothing is spent on articles", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_FLAG: "prompts" });
  assert.equal(r.outputs.outcome, "none");
  assert.ok(r.report.candidates.every((c) => c.excluded));
  assert.equal(r.report.articles.search.length, 0);
});

test("last week's unpicked candidates compete again, before any new drafts", () => {
  const previous = {
    name: "2026-11-27",
    report: { attempts: [
      { n: 1, prompt: "Reused one: answer first, then the facts that matter.", reason: "missed", distance: 0.2 },
      { n: 2, prompt: "Reused two: every claim must come from the source.", reason: "missed", distance: 0.1 },
    ] },
  };
  const root = makeRoot({ previous });
  const r = runWeekly(root);
  assertChallenger(root, r);
  const reused = r.report.candidates.filter((c) => c.from?.report === "evals/2026-11-27.json");
  assert.equal(reused.length, 2);
  assert.equal(reused[0].prompt, previous.report.attempts[1].prompt, "closest miss first");
});

test("the same week runs the same way: same writer, same pick", () => {
  const a = runWeekly(makeRoot(), { FAKE_WIKI_SEED: "fixed" });
  const b = runWeekly(makeRoot(), { FAKE_WIKI_SEED: "fixed" });
  assert.equal(a.report.writer.name, b.report.writer.name);
  assert.equal(a.report.challenger.prompt, b.report.challenger.prompt);
});

test("either writer works, each judged by the other family", () => {
  for (const name of ["gpt", "claude"]) {
    const root = makeRoot();
    const r = runWeekly(root, { WRITER: name });
    assertChallenger(root, r);
    const w = r.report.writer;
    assert.equal(w.name, name);
    assert.notEqual(/^claude-/.test(w.model), /^claude-/.test(w.judge.model), "writer and judge are different families");
    assert.notEqual(/^claude-/.test(w.model), /^claude-/.test(w.keyPoints.model), "so is the answer key");
  }
});

test("CI's re-check accepts what the pipeline writes, for every outcome", () => {
  for (const env of [{}, { FAKE_QUALITY: "none" }, { FAKE_DOWN_AFTER: "68" }, { FAKE_DRAFTER: "broken" }]) {
    const root = makeRoot();
    const r = runWeekly(root, env);
    assert.deepEqual(recheckV2("report", r.report, repoOf(root)), [], JSON.stringify(env));
  }
});

test("CI's re-check catches a tampered report", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_QUALITY: "none" });
  const forged = structuredClone(r.report);
  forged.challenger.metAllTargets = true;
  assert.ok(recheckV2("report", forged, repoOf(root)).some((e) => /metAllTargets/.test(e)));
  const swapped = structuredClone(r.report);
  swapped.challenger.prompt = "Something else entirely.";
  assert.ok(recheckV2("report", swapped, repoOf(root)).length > 0);
});

test("many summaries make something up: quiz articles are topped up until enough pass the publication check", () => {
  const root = makeRoot();
  const r = runWeekly(root, { FAKE_MADEUP_RATE: "0.45" });
  assertChallenger(root, r);
  const pub = r.report.publication;
  assert.ok(pub.results.some((x) => !x.pass), "some articles were left out");
  assert.ok(pub.published.length >= 5);
  assert.ok(r.report.estimates.some((e) => /quiz round 2/.test(e.label)), "a top-up round ran");
  // Nothing that failed the check is published.
  const left = new Set(pub.results.filter((x) => !x.pass).map((x) => x.slug));
  for (const slug of pub.published) assert.ok(!left.has(slug));
  for (const slug of left) assert.ok(!exists(root, `content/articles/${slug}`), `${slug} must not be published`);
});

// Prompt texts that the fake writer treats a given way (see fakeKind).
const promptOfKind = (kind, base) => {
  for (let i = 0; ; i++) if (fakeKind(`${base} ${i}.`) === kind) return `${base} ${i}.`;
};

test("the pick can't be published: the next-best candidate takes the slot", () => {
  // PUBFAIL makes one thing up per summary: it still ranks first (one small miss), but no quiz article
  // can carry it. The other prompt misses coverage but publishes cleanly.
  const bad = promptOfKind(0, "PUBFAIL");
  const good = promptOfKind(1, "A clean prompt that drops some points");
  const root = makeRoot({ queue: [bad, good] });
  const r = runWeekly(root, { FAKE_DRAFTER: "broken" });
  const c = assertChallenger(root, r);
  assert.equal(c.prompt, good, "the unpublishable pick was passed over");
  assert.equal(r.report.alternates.length, 1);
  assert.match(r.report.alternates[0].why, /publication check/);
  assert.match(c.selectedBecause, /couldn't get enough quiz articles past the publication check/);
});

test("nothing can be published, by anyone: pending, nothing activated", () => {
  const root = makeRoot({ queue: [promptOfKind(0, "PUBFAIL one"), promptOfKind(0, "PUBFAIL two")] });
  const r = runWeekly(root, { FAKE_DRAFTER: "broken" });
  assert.equal(r.outputs.outcome, "pending");
  assert.deepEqual(read(root, "prompts/openai/active.json"), []);
  assert.equal(r.report.alternates.length, 2);
});
