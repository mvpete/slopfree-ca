// Offline stand-ins for DRY_RUN=1: fake model clients behind the real tasks, cache, budget and error
// handling (only the HTTP call is replaced), and a fake Wikipedia. Knobs, all optional:
//   FAKE_QUALITY=mixed|none|all   how candidate prompts do: some meet the targets, none do, all do
//   FAKE_DOWN_AFTER=<n>           after n paid model calls, the provider is unavailable
//   FAKE_DOWN_PROVIDER=openai|claude|any  which provider goes down (default any)
//   FAKE_DRAFTER=broken           the drafter returns nothing usable
//   FAKE_FLAG=all|prompts         moderation flags everything, or only prompt texts
//   FAKE_MADEUP_RATE=<0..1>       share of prompted summaries that also make something up
//   FAKE_COST_SCALE=<x>           charge x times the real-looking cost
//   FAKE_WIKI_SEED=<s>            article picks; random per process unless set
import { ProviderUnavailable, isClaude } from "./llm.js";
import { slugify, wordCount } from "./util.js";

const hash = (s) => [...String(s)].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
export const FILLER = "In this context, it is also worth noting here that ";
const MADE_UP = "Historians also agree this was the first of its kind.";
const PUBFAIL_MARK = String.fromCharCode(0x200b); // zero-width space: changes no word count or measure
const sentencesOf = (t) => t.replace(/\n+/g, " ").split(/(?<=[.!?])\s+/).filter((s) => s.length > 40);
const tokens = (s) => Math.ceil(String(s ?? "").length / 4);

// A summarize prompt is "<wrapper>\n\n<article>[\n\n<postfix>]". Fake articles never contain a blank
// line, so the first one after the article starts the postfix.
function splitSummarizeUser(user) {
  const body = user.slice(user.indexOf("\n\n") + 2);
  const cut = body.indexOf("\n\n");
  return cut >= 0 ? { article: body.slice(0, cut), postfix: body.slice(cut + 2) } : { article: body, postfix: null };
}

// What a prompt does in the fake writer (FAKE_QUALITY=mixed): 0 meets every target, 1 drops points,
// 2 keeps the filler, 3 makes something up. Exported so tests can pick prompts by behaviour.
export const fakeKind = (postfix) => hash(postfix) % 4;

export function createFakeClients(budget, env = process.env) {
  let paid = 0;
  const mode = env.FAKE_QUALITY || "mixed";
  const downAfter = env.FAKE_DOWN_AFTER === undefined || env.FAKE_DOWN_AFTER === "" ? Infinity : Number(env.FAKE_DOWN_AFTER);
  const downWho = env.FAKE_DOWN_PROVIDER || "any";

  const gate = (model) => {
    const who = isClaude(model) ? "claude" : "openai";
    if (paid >= downAfter && (downWho === "any" || downWho === who)) throw new ProviderUnavailable(`fake ${who} is down (FAKE_DOWN_AFTER=${env.FAKE_DOWN_AFTER})`);
    paid += 1;
  };
  // FAKE_COST_SCALE: charge more than the text suggests, to make a run hit the budget partway through.
  const scale = Number(env.FAKE_COST_SCALE) || 1;
  const charge = (opts, out) => {
    const input = Math.ceil((tokens(opts.system) + tokens(opts.shared) + tokens(opts.user)) * scale);
    const output = Math.ceil((tokens(typeof out === "string" ? out : JSON.stringify(out)) + 200) * scale); // + some reasoning
    budget.add(input + output, opts.model, input, output, { role: opts.role });
  };

  // FAKE_MADEUP_RATE: this share of prompted summaries also makes something up (publication-check tests).
  const madeUpRate = Number(env.FAKE_MADEUP_RATE) || 0;
  function summarize(user) {
    let s = summarize0(user);
    const { postfix } = splitSummarizeUser(user);
    // A prompt containing PUBFAIL makes one thing up in every summary, so none can be published.
    // (marked with a zero-width space, so word counts and every other measure are unchanged)
    if (postfix && postfix.includes("PUBFAIL")) s += PUBFAIL_MARK;
    return postfix && madeUpRate && (hash(user) % 1000) / 1000 < madeUpRate ? `${s} ${MADE_UP}` : s;
  }
  function summarize0(user) {
    const { article, postfix } = splitSummarizeUser(user);
    const all = sentencesOf(article).slice(0, 30);
    if (!postfix) return all.map((s) => FILLER + s).join(" ");
    const kind = mode === "all" ? 0 : mode === "none" ? 1 : fakeKind(postfix);
    if (kind === 0) return all.join(" "); // every point, no filler: meets every target
    if (kind === 1) return all.filter((_, i) => i % 5 < 3).join(" "); // drops 40% of the points
    if (kind === 2) return all.map((s) => FILLER + s).join(" ").slice(0, -1) + "."; // keeps the filler
    return all.join(" ") + " " + MADE_UP; // makes something up
  }

  function judge(opts) {
    const points = (opts.shared.split("\nKEY POINTS:\n")[1] || "").split("\n").filter(Boolean).map((l) => l.replace(/^\d+\.\s*/, ""));
    const summary = opts.user.replace(/^SUMMARY:\n/, "");
    const covered = points.map((p, i) => (summary.includes(p) ? i + 1 : null)).filter(Boolean);
    const unsupported = summary.split(MADE_UP).length - 1 + (summary.includes(PUBFAIL_MARK) ? 1 : 0);
    const style = summary.split(FILLER).length - 1;
    return { covered, unsupported: Array(unsupported).fill(MADE_UP), style: Array(style).fill("worth noting") };
  }

  async function chat(opts) {
    gate(opts.model);
    let out;
    const role = opts.role || "";
    if (role === "keyPoints") {
      const text = opts.user.slice(opts.user.indexOf("\n\n") + 2);
      const max = Number((opts.system.match(/At most (\d+) points/) || [])[1]) || 30;
      out = { points: sentencesOf(text).slice(0, Math.min(max, 20)) };
    } else if (role === "summary") out = summarize(opts.user);
    else if (/judge|screen|publication/i.test(role)) out = judge(opts);
    else if (role === "drafter") {
      if (env.FAKE_DRAFTER === "broken") out = { nope: true };
      else {
        const n = Number((opts.system.match(/Write (\d+) candidates/) || [])[1]) || 1;
        const seed = hash(opts.user);
        out = { candidates: Array.from({ length: n }, (_, i) => ({ prompt: `Draft ${seed.toString(36)}-${i}: keep every fact, cut every filler word.`, idea: `fake idea ${i}` })) };
      }
    } else if (role === "questions" || role === "question") {
      const sums = opts.user.split(/\n\nSUMMARY \d+:\n/).slice(1);
      const first = sentencesOf(sums[0] || "")[0] || sums[0] || "";
      const quote = first.replace(FILLER, "").slice(0, 60).trim();
      out = { text: "Which is true?", options: [quote.slice(0, 40), "Option B", "Option C", "Option D"], answer: 0, quotes: sums.map(() => quote) };
    } else if (role === "ping") out = "OK";
    else out = opts.schema || opts.json ? {} : "OK";
    charge(opts, out);
    return opts.schema || opts.json ? out : String(out);
  }

  async function moderate(input) {
    gate("omni-moderation");
    if (env.FAKE_FLAG === "all") return true;
    if (env.FAKE_FLAG === "prompts" && !/Fact \d+ about/.test(input)) return true; // summaries quote the facts; prompts don't
    return false;
  }

  return { openai: { chat, moderate }, claude: { chat }, get paid() { return paid; } };
}

// Fake Wikipedia: long, varied, deterministic articles. Picks are random per process unless seeded,
// so tests can prove a rerun reuses the saved picks instead of picking new ones.
export function createFakeWiki(env = process.env) {
  let state = env.FAKE_WIKI_SEED ? hash(env.FAKE_WIKI_SEED) : (Math.random() * 2 ** 32) >>> 0;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const article = (title) => {
    const h = hash(title);
    const lines = Array.from({ length: 60 }, (_, i) => `Fact ${i + 1} about ${title} is that item ${(h + i * 7919) % 100000} happened in year ${1800 + ((h + i) % 220)} near place ${(h >> 3) % 997}.`);
    const text = lines.join(" ");
    return {
      slug: slugify(title),
      source: { title, pageid: h, revision: h % 1000000, url: `https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(title)}`, license: "CC BY-SA 4.0", words: wordCount(text) },
      text,
    };
  };
  return {
    async pickArticles(n, { exclude = new Set() } = {}) {
      const picked = [];
      while (picked.length < n) {
        const a = article(`Fake topic ${next().toString(36)}`);
        if (exclude.has(a.slug)) continue;
        exclude.add(a.slug);
        picked.push(a);
      }
      return picked;
    },
    async fetchArticle(title) {
      return article(title);
    },
  };
}
