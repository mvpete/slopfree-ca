// Test helpers: a throwaway repo root with a golden prompt, and a way to run the weekly search in it
// fully offline (fake model clients behind the real code, fake Wikipedia). No network, no spending.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const FENCE = "`".repeat(3);

export function makeRoot({ queue = [], previous = null, losers = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "slopfree-test-"));
  const p = (rel) => path.join(root, rel);
  fs.mkdirSync(p("prompts/openai/losers"), { recursive: true });
  fs.mkdirSync(p("prompts/queue"), { recursive: true });
  fs.mkdirSync(p("evals"), { recursive: true });
  fs.mkdirSync(p("content/articles"), { recursive: true });
  fs.writeFileSync(p("prompts/openai/golden.json"), JSON.stringify({ id: "p-0001", since: "2026-11-20" }));
  fs.writeFileSync(p("prompts/openai/p-0001.md"), "Golden test prompt: give the reader the essentials in as few words as possible.");
  fs.writeFileSync(p("prompts/openai/active.json"), "[]");
  queue.forEach((text, i) => fs.writeFileSync(p(`prompts/queue/tester${i}-2026-11-2${i}.md`), text));
  losers.forEach((text, i) => fs.writeFileSync(p(`prompts/openai/losers/p-000${i + 2}.md`), `# Prompt ${i + 2}: close but no cigar\n\n## Prompt\n\n${FENCE}text\n${text}\n${FENCE}\n`));
  if (previous) fs.writeFileSync(p(`evals/${previous.name}.json`), JSON.stringify(previous.report));
  return root;
}

// Run scripts/weekly-topics.js in root. Returns exit status, the workflow outputs, the report and the log.
export function runWeekly(root, env = {}) {
  const outFile = path.join(root, ".github-output");
  fs.rmSync(outFile, { force: true });
  const r = spawnSync(process.execPath, [path.join(REPO, "scripts/weekly-topics.js")], {
    cwd: REPO,
    encoding: "utf8",
    env: {
      ...process.env,
      DRY_RUN: "1",
      FAKE_WIKI: "1",
      SLOPFREE_ROOT: root,
      RUN_DATE: "2026-12-04",
      GITHUB_OUTPUT: outFile,
      OPENAI_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      LLM_CACHE: "",
      ...env,
    },
  });
  const outputs = fs.existsSync(outFile)
    ? Object.fromEntries(fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]))
    : {};
  const reports = fs.readdirSync(path.join(root, "evals")).filter((f) => /^2026-12-04(-run\d+)?\.json$/.test(f)).sort();
  const report = reports.length ? JSON.parse(fs.readFileSync(path.join(root, "evals", reports.at(-1)), "utf8")) : null;
  return { status: r.status, outputs, report, log: r.stdout + r.stderr };
}

// A rerun in CI starts from a fresh checkout; only .cache (the paid calls, picks and spend) survives.
// checkout() remembers the starting files; rerunFrom() puts them back and keeps .cache.
export function checkout(root) {
  const snap = fs.mkdtempSync(path.join(os.tmpdir(), "slopfree-snap-"));
  fs.cpSync(root, snap, { recursive: true });
  return snap;
}
export function rerunFrom(root, snap) {
  if (!root.startsWith(os.tmpdir())) throw new Error(`refusing to reset ${root}: not a test folder`);
  for (const name of fs.readdirSync(root)) if (name !== ".cache") fs.rmSync(path.join(root, name), { recursive: true, force: true });
  for (const name of fs.readdirSync(snap)) if (name !== ".cache") fs.cpSync(path.join(snap, name), path.join(root, name), { recursive: true });
}

export const read = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
export const exists = (root, rel) => fs.existsSync(path.join(root, rel));
