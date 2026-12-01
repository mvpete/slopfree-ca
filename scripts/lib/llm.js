// Model clients with one shared, hard dollar budget. OpenAI over plain fetch, Claude through the
// Anthropic SDK. createLLM sends each call to the right provider by model name, and replays calls it
// has already paid for from a cache file, so a rerun never pays twice.
import Anthropic from "@anthropic-ai/sdk";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { sleep } from "./util.js";

// Stop spending: the budget is gone. Everything that catches this finishes with what it has.
export class BudgetExceeded extends Error {}
// Stop spending: a provider can't be used (no credit, over a spending limit, bad key, down after
// retries). It extends BudgetExceeded on purpose: every place that stops cleanly at the budget also
// stops cleanly here, keeps what was already bought, and still produces a result.
export class ProviderUnavailable extends BudgetExceeded {
  constructor(message) {
    super(message);
    this.name = "ProviderUnavailable";
  }
}

// prices: { model: { input, output } } in dollars per million tokens. A model with no price
// counts at the most expensive known price, so a typo in the config can't slip past the cap.
// assumed: expected output tokens per job (cfg.budget.assumedOutputTokens), for the check before each call.
// spent: what earlier runs this week already spent (the cap is per week, not per process).
// onSpend(usd): called after every paid call, to save the running total.
export function createBudget(maxUsd, prices = {}, { assumed = {}, spent = 0, onSpend = null } = {}) {
  let used = 0;
  let usd = spent;
  let cached = 0;
  const byModel = {};
  const byRole = {}; // { role: { calls, output } }: real output sizes, so later estimates improve
  const known = Object.values(prices);
  const fallback = {
    input: Math.max(0, ...known.map((p) => p.input)),
    output: Math.max(0, ...known.map((p) => p.output)),
  };
  // Cached input: writing to the cache costs 1.25x the input price, reading from it 0.1x.
  const cost = (model, input, output, cacheWrite = 0, cacheRead = 0) => {
    const p = prices[model] || fallback;
    return ((input + cacheWrite * 1.25 + cacheRead * 0.1) * p.input + output * p.output) / 1e6;
  };
  const OUT = { questions: "question", publication: "screenJudge" };
  return {
    // Before a call: refuse it if its likely cost (input now, output as configured for this job)
    // would take spending past the cap. The cap can then only be passed by a reply that runs far
    // longer than expected.
    precheck(model, role = "other", inputChars = 0) {
      const outTokens = role === "ping" ? 64 : assumed[OUT[role] || role] ?? 1000;
      const est = cost(model, Math.ceil(inputChars / 4), outTokens);
      if (usd + est > maxUsd) throw new BudgetExceeded(`Budget of ${maxUsd.toFixed(2)} nearly spent: the next call (about ${est.toFixed(3)}) would not fit`);
      return est;
    },
    add(n, model = "unknown", input = 0, output = 0, { cacheWrite = 0, cacheRead = 0, role = "other" } = {}) {
      used += n;
      const c = cost(model, input, output, cacheWrite, cacheRead);
      usd += c;
      const m = (byModel[model] ||= { input: 0, output: 0, cachedInput: 0, usd: 0 });
      m.input += input + cacheWrite;
      m.cachedInput += cacheRead;
      m.output += output;
      m.usd += c;
      const r = (byRole[role] ||= { calls: 0, output: 0, usd: 0 });
      r.calls += 1;
      r.output += output;
      r.usd += c;
      onSpend?.(usd);
      if (usd > maxUsd) throw new BudgetExceeded(`Budget of $${maxUsd.toFixed(2)} spent`);
    },
    get used() { return used; },
    get usd() { return usd; },
    get earlier() { return spent; },
    get left() { return maxUsd - usd; },
    get byModel() { return byModel; },
    get byRole() { return byRole; },
    // A reply replayed from the cache: free, but counted so reports show it.
    hit(role = "other") {
      const r = (byRole[role] ||= { calls: 0, output: 0, usd: 0 });
      r.cached = (r.cached || 0) + 1;
      cached += 1;
    },
    get cached() { return cached; },
  };
}

// "gpt-6.2-sol: 400,000 in, 40,000 out, $1.20; ..." for logs and PR bodies.
export const spendLine = (budget) =>
  Object.entries(budget.byModel)
    .map(([m, t]) => `${m}: ${t.input.toLocaleString()} in, ${t.output.toLocaleString()} out, $${t.usd.toFixed(2)}`)
    .join("; ") || "none";

function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error("Model did not return JSON");
  }
}

export const isClaude = (model) => /^claude-/.test(model);

// A file of replies already paid for: one JSON line per call, keyed by everything that shapes the reply.
export function createCallCache(file) {
  const map = new Map();
  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const { k, v } = JSON.parse(line);
        map.set(k, v);
      } catch {
        // a half-written last line from a crash: ignore it
      }
    }
  }
  if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  const keyOf = (kind, o) =>
    createHash("sha256")
      .update(JSON.stringify([kind, o.model ?? null, o.system ?? null, o.shared ?? null, o.user ?? o.input ?? null, o.schema ?? null, o.effort ?? null, !!o.json, o.maxTokens ?? null]))
      .digest("hex");
  return {
    get size() { return map.size; },
    lookup(kind, o) {
      const k = keyOf(kind, o);
      return map.has(k) ? { hit: true, value: structuredClone(map.get(k)) } : { hit: false, k };
    },
    store(k, v) {
      map.set(k, v);
      if (file) fs.appendFileSync(file, JSON.stringify({ k, v }) + "\n");
    },
  };
}

// One chat() for every model. Each provider's key is only needed if a model from it is used.
// cacheFile: replies already paid for are replayed from it, free. clients: stand-ins for tests.
export function createLLM({ budget, openaiKey, anthropicKey, cacheFile = null, clients = {} }) {
  let openai = clients.openai;
  let claude = clients.claude;
  const get = (model) =>
    isClaude(model)
      ? (claude ||= createClaude({ apiKey: anthropicKey, budget }))
      : (openai ||= createOpenAI({ apiKey: openaiKey, budget }));
  const cache = createCallCache(cacheFile);
  // opts.nocache: always ask the provider (preflight pings must test the real thing).
  const cached = async (kind, opts, call) => {
    if (opts.nocache) {
      if (kind === "chat") budget.precheck?.(opts.model, opts.role, String(opts.user ?? "").length);
      return call();
    }
    const found = cache.lookup(kind, opts);
    if (found.hit) {
      budget.hit(opts.role || kind);
      return found.value;
    }
    if (kind === "chat") budget.precheck?.(opts.model, opts.role, String(opts.system ?? "").length + String(opts.shared ?? "").length + String(opts.user ?? "").length);
    const value = await call();
    cache.store(found.k, value);
    return value;
  };
  return {
    cache,
    chat: (opts) => cached("chat", opts, () => get(opts.model).chat(opts)),
    moderate: (input, { nocache = false } = {}) => cached("moderation", { input, nocache }, () => (openai ||= createOpenAI({ apiKey: openaiKey, budget })).moderate(input)),
  };
}

// Claude: structured output against a JSON schema, so replies always parse. No refusal fallbacks
// on purpose: a different model quietly grading some summaries would make the comparison unfair,
// so a refusal is an error and that article is skipped.
export function createClaude({ apiKey, budget }) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const client = new Anthropic({ apiKey, maxRetries: 4 });

  // shared: text that many calls repeat word for word (an article and its key points). It goes first,
  // marked for caching, so the second and later calls read it at a tenth of the price.
  // effort: null leaves the model's own default, which is what production traffic gets.
  async function chat({ model, system, shared, user, schema, effort = null, role, maxTokens = 16000 }) {
    const content = shared
      ? [{ type: "text", text: shared, cache_control: { type: "ephemeral" } }, { type: "text", text: user }]
      : user;
    const body = { model, max_tokens: maxTokens, messages: [{ role: "user", content }] };
    if (effort) body.output_config = { effort };
    if (system) body.system = system;
    if (schema) body.output_config = { ...body.output_config, format: { type: "json_schema", schema } };
    let res;
    try {
      res = await client.messages.create(body);
    } catch (e) {
      throw claudeError(e);
    }
    const u = res.usage || {};
    const input = u.input_tokens ?? 0;
    const output = u.output_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    budget.add(input + output + cacheWrite + cacheRead, model, input, output, { cacheWrite, cacheRead, role });
    if (res.stop_reason === "refusal") throw new Error(`${model} declined (${res.stop_details?.category ?? "no category"})`);
    if (res.stop_reason === "max_tokens") throw new Error(`${model} ran out of output tokens`);
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    return schema ? parseJSON(text) : text;
  }

  return { chat };
}

// Which Claude errors mean "stop spending" (no retry can help this run) and which are one bad call.
export function claudeError(e) {
  const status = e?.status;
  const msg = String(e?.message || e).slice(0, 300);
  if (status === 401 || status === 403) return new ProviderUnavailable(`Claude ${status}: ${msg} (check ANTHROPIC_API_KEY)`);
  if (/credit balance|billing|spend limit|spending limit/i.test(msg)) return new ProviderUnavailable(`Claude ${status ?? ""}: ${msg} (the Anthropic account is out of credit or over its limit)`);
  // The SDK has already retried these (maxRetries): the service is down or overloaded for now.
  if (status === 429 || status === 529 || (status && status >= 500) || e?.name === "APIConnectionError" || e?.name === "APIConnectionTimeoutError")
    return new ProviderUnavailable(`Claude unavailable after retries: ${msg}`);
  return new Error(`Claude ${status ?? ""}: ${msg}`);
}

export function createOpenAI({ apiKey, budget }) {
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set");

  async function post(path, body) {
    let last = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      let res;
      try {
        res = await fetch("https://api.openai.com" + path, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (e) {
        last = `OpenAI network error: ${e.message}`;
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      if (res.ok) return res.json();
      const detail = await res.text();
      last = `OpenAI ${res.status}: ${detail.slice(0, 300)}`;
      const stop = openaiStop(res.status, detail);
      if (stop) throw new ProviderUnavailable(`${last} (${stop})`);
      if (res.status !== 429 && res.status < 500) throw new Error(last);
      await sleep(2000 * 2 ** attempt);
    }
    throw new ProviderUnavailable(`OpenAI kept failing on ${path}. Last error: ${last}`);
  }

  // OpenAI caches repeated prompt prefixes by itself, so shared just goes first.
  // effort: sent as reasoning_effort when set; null leaves the model's default.
  async function chat({ model, system, shared, user, json = false, schema, effort = null, role, maxTokens = null }) {
    json ||= !!schema;
    if (schema) system = `${system || ""}\n\nReturn JSON matching this schema: ${JSON.stringify(schema)}`.trim();
    const messages = [];
    if (system) messages.push({ role: "system", content: system });
    messages.push({ role: "user", content: shared ? `${shared}\n\n${user}` : user });
    const body = { model, messages };
    if (effort) body.reasoning_effort = effort;
    if (maxTokens) body.max_completion_tokens = maxTokens;
    if (json) body.response_format = { type: "json_object" };
    const data = await post("/v1/chat/completions", body);
    // Cached prompt tokens are cheaper at OpenAI too, but we charge them at full price: the cap stays safe.
    budget.add(data.usage?.total_tokens ?? 0, model, data.usage?.prompt_tokens ?? 0, data.usage?.completion_tokens ?? 0, { role });
    const text = data.choices?.[0]?.message?.content ?? "";
    return json ? parseJSON(text) : text;
  }

  async function moderate(input) {
    const data = await post("/v1/moderations", { model: "omni-moderation-latest", input });
    return data.results?.[0]?.flagged === true;
  }

  return { chat, moderate };
}

// OpenAI errors that no retry can fix during this run.
export function openaiStop(status, detail) {
  if (/insufficient_quota|billing_hard_limit|spend_limit|spending limit/i.test(detail)) return "the OpenAI account is out of credit or over its spending limit";
  if (status === 401 || /invalid_api_key/.test(detail)) return "check OPENAI_API_KEY";
  if (status === 403) return "the key isn't allowed to use this model or endpoint";
  return null;
}
