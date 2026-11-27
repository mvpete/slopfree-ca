// Money safety: which provider errors stop spending, the paid-call cache, the per-call check, the
// per-week cap, and a guard that the configured week fits the budget (CI fails if someone edits the
// config into a plan that can't finish under the cap).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBudget, createCallCache, createLLM, claudeError, openaiStop, BudgetExceeded, ProviderUnavailable } from "../scripts/lib/llm.js";
import { loadConfig, writerSetup } from "../scripts/lib/config.js";
import { weekPlan, callCost } from "../scripts/lib/estimate.js";

const PRICES = { big: { input: 2, output: 10 }, small: { input: 0.1, output: 0.5 } };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "slopfree-money-"));

test("provider errors that no retry can fix stop spending", () => {
  assert.ok(claudeError({ status: 401, message: "invalid x-api-key" }) instanceof ProviderUnavailable);
  assert.ok(claudeError({ status: 400, message: "Your credit balance is too low to access the API" }) instanceof ProviderUnavailable);
  assert.ok(claudeError({ status: 529, message: "Overloaded" }) instanceof ProviderUnavailable);
  assert.ok(claudeError({ name: "APIConnectionError", message: "Connection error." }) instanceof ProviderUnavailable);
  const bad = claudeError({ status: 400, message: "messages: field required" });
  assert.ok(!(bad instanceof ProviderUnavailable), "a malformed request is one bad call, not an outage");
  assert.match(openaiStop(429, '{"error":{"code":"project_spend_limit_exceeded","type":"insufficient_quota"}}'), /spending limit/);
  assert.match(openaiStop(401, '{"error":{"code":"invalid_api_key"}}'), /OPENAI_API_KEY/);
  assert.equal(openaiStop(429, '{"error":{"code":"rate_limit_exceeded"}}'), null, "a plain rate limit is retried");
  assert.ok(new ProviderUnavailable("x") instanceof BudgetExceeded, "so every clean stop-at-budget path also handles it");
});

test("paid replies are cached and replayed free", async () => {
  const file = path.join(tmp(), "calls.jsonl");
  const budget = createBudget(2, PRICES);
  let calls = 0;
  const fake = { chat: async (o) => { calls++; budget.add(0, o.model, 1000, 1000, { role: o.role }); return { ok: calls }; } };
  const llm = createLLM({ budget, cacheFile: file, clients: { openai: fake } });
  const a = await llm.chat({ model: "big", role: "judge", user: "same" });
  const b = await llm.chat({ model: "big", role: "judge", user: "same" });
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.equal(budget.cached, 1);
  // A new process reads the file: still free.
  const budget2 = createBudget(2, PRICES);
  const llm2 = createLLM({ budget: budget2, cacheFile: file, clients: { openai: fake } });
  assert.deepEqual(await llm2.chat({ model: "big", role: "judge", user: "same" }), a);
  assert.equal(calls, 1);
  assert.equal(budget2.usd, 0);
  // A different request is not.
  await llm2.chat({ model: "big", role: "judge", user: "different" });
  assert.equal(calls, 2);
});

test("a half-written cache line from a crash is ignored", () => {
  const file = path.join(tmp(), "calls.jsonl");
  fs.writeFileSync(file, JSON.stringify({ k: "a", v: 1 }) + "\n" + '{"k":"b","v":');
  const c = createCallCache(file);
  assert.equal(c.size, 1);
});

test("pings skip the cache, so preflight tests the real provider", async () => {
  const budget = createBudget(2, PRICES);
  let calls = 0;
  const llm = createLLM({ budget, cacheFile: path.join(tmp(), "c.jsonl"), clients: { openai: { chat: async () => (calls++, "OK") } } });
  await llm.chat({ model: "small", role: "ping", user: "hi", nocache: true });
  await llm.chat({ model: "small", role: "ping", user: "hi", nocache: true });
  assert.equal(calls, 2);
});

test("a call that wouldn't fit what's left is refused before it's made", async () => {
  const budget = createBudget(0.01, PRICES, { assumed: { judge: 2000 } });
  let calls = 0;
  const llm = createLLM({ budget, clients: { openai: { chat: async () => (calls++, "x") } } });
  await assert.rejects(() => llm.chat({ model: "big", role: "judge", user: "x".repeat(4000) }), BudgetExceeded);
  assert.equal(calls, 0, "no money spent on a call that couldn't be paid for");
});

test("the cap is per week: a rerun starts from what earlier runs spent", () => {
  let saved = null;
  const first = createBudget(2, PRICES, { onSpend: (u) => (saved = u) });
  first.add(0, "big", 500_000, 0); // $1.00
  assert.equal(saved, 1);
  const rerun = createBudget(2, PRICES, { spent: saved });
  assert.equal(rerun.left, 1);
  assert.throws(() => rerun.add(0, "big", 600_000, 0), BudgetExceeded);
});

test("cache writes cost 1.25x, reads 0.1x (Claude); other providers charged in full", () => {
  const p = { "claude-x": { input: 1, output: 0 }, "gpt-x": { input: 1, output: 0 } };
  assert.equal(callCost(p, { model: "claude-x", calls: 3, cachedInput: 1e6, perArticle: 3 }), 1.25 + 0.2);
  assert.equal(callCost(p, { model: "gpt-x", calls: 3, cachedInput: 1e6, perArticle: 3 }), 3);
});

test("the configured week fits the cap, for either writer, with the safety margin", () => {
  for (const name of ["gpt", "claude"]) {
    process.env.WRITER = name;
    const cfg = loadConfig();
    const onePath = weekPlan({ ...cfg, search: { ...cfg.search, finalists: 1 } }, { drafts: 1 }).total;
    assert.ok(onePath * cfg.budget.safety <= cfg.budget.maxUsd, `${name}: one complete path is $${onePath.toFixed(2)} x ${cfg.budget.safety} > $${cfg.budget.maxUsd}`);
    for (const m of [cfg.writer, cfg.writer.judge, cfg.writer.screenJudge, cfg.writer.keyPoints, cfg.drafter, cfg.questions])
      assert.ok(cfg.budget.prices[m.model], `${m.model} has a price`);
  }
  delete process.env.WRITER;
});

test("writers are always judged, screened and given answer keys by the other family", () => {
  const cfg = JSON.parse(fs.readFileSync(new URL("../slopfree.config.json", import.meta.url), "utf8"));
  for (const name of cfg.writers) {
    const w = writerSetup(cfg.roles, cfg.writers, name);
    const fam = (m) => (/^claude-/.test(m) ? "claude" : "gpt");
    for (const r of [w.judge, w.screenJudge, w.keyPoints]) assert.notEqual(fam(r.model), fam(w.model), `${name}: ${r.role} is ${r.model}`);
  }
  assert.throws(() => writerSetup({}, ["gpt", "claude"], "gpt"), /missing "gpt-writer"/);
});
