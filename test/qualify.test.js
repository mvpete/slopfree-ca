// Deterministic tests for targets, margins, objectives and ranking (scripts/lib/qualify.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { articleRow, scoreSet, qualify, objectiveScore, rank, measure, reasonOf } from "../scripts/lib/qualify.js";

const TARGETS = { keyPointCoverage: { min: 0.75 }, compression: { min: 0.1 }, unsupported: { max: 0 }, emDashes: { max: 0 }, style: { maxOverPlain: 0 } };
const plain = { words: 200, dashes: 1, covered: [true, true, true, false], unsupported: 1, style: 4 };
const run = (o = {}) => ({ words: 150, dashes: 0, covered: [true, true, true, true], unsupported: 0, style: 1, ...o });
const set = (...runs) => scoreSet(runs.map((r, i) => articleRow("a" + i, plain, r)));

test("pooled numbers: coverage, compression, density", () => {
  const sc = set(run(), run({ covered: [true, false, false, false] }));
  assert.equal(sc.keyPoints, 8);
  assert.equal(sc.kept, 5);
  assert.equal(sc.coverage, 5 / 8);
  assert.equal(sc.compression, 1 - 300 / 400);
  assert.equal(sc.plainKept, 6);
  assert.equal(sc.density, 5 / 300 / (6 / 400));
});

test("meets every target: passes with room to spare on each", () => {
  const r = qualify(set(run()), TARGETS);
  assert.equal(r.passed, true, reasonOf(r));
  assert.equal(r.distance, 0);
  for (const m of Object.values(r.margins)) assert.ok(m.margin >= 0);
  assert.equal(reasonOf(r), "Passed.");
});

test("each target fails on its own, with a signed margin", () => {
  const cases = [
    [run({ covered: [true, true, false, false] }), "keyPointCoverage", -0.25],
    [run({ words: 190 }), "compression", 0.05 - 0.1],
    [run({ unsupported: 2 }), "unsupported", -2],
    [run({ dashes: 1 }), "emDashes", -1],
    [run({ style: 6 }), "style", -2],
  ];
  for (const [r0, check, margin] of cases) {
    const r = qualify(set(r0), TARGETS);
    assert.deepEqual(r.failures.map((f) => f.check), [check], check);
    assert.ok(Math.abs(r.margins[check].margin - margin) < 1e-9, `${check} margin ${r.margins[check].margin}`);
    assert.ok(r.distance > 0);
  }
});

test("style can be an absolute cap or relative to the plain summary", () => {
  const sc = set(run({ style: 3 }));
  assert.equal(qualify(sc, { style: { maxOverPlain: 0 } }).passed, true); // 3 <= plain 4
  assert.equal(qualify(sc, { style: { max: 2 } }).passed, false);
  assert.equal(qualify(sc, { style: { maxOverPlain: -2 } }).passed, false); // must beat plain by 2
});

test("a target set to null, or left out, is off", () => {
  const sc = set(run({ unsupported: 5, covered: [false, false, false, false] }));
  const r = qualify(sc, { ...TARGETS, unsupported: null, keyPointCoverage: undefined });
  assert.ok(!("unsupported" in r.margins) && !("keyPointCoverage" in r.margins));
  assert.equal(r.passed, true);
});

test("style relative to plain needs a graded plain summary", () => {
  const sc = scoreSet([articleRow("a", { words: 200 }, run())]);
  const r = qualify(sc, TARGETS);
  assert.ok(r.failures.some((f) => f.check === "style" && /weren't graded/.test(f.message)));
});

test("no usable articles never passes", () => {
  const r = qualify(scoreSet([]), TARGETS);
  assert.equal(r.passed, false);
  assert.equal(r.distance, Infinity);
});

test("closer misses rank ahead; passing ranks first; ties break on objective, length, then number", () => {
  const entry = (n, sc, len = 100) => ({ n, promptLength: len, result: qualify(sc, TARGETS), objective: objectiveScore(sc, { keyPointCoverage: 1, compression: 1 }) });
  const pass = entry(3, set(run()));
  const near = entry(1, set(run({ covered: [true, true, true, false] })));
  const far = entry(2, set(run({ covered: [true, false, false, false] })));
  assert.deepEqual([far, near, pass].sort(rank).map((e) => e.n), [3, 1, 2]);
  const a = entry(5, set(run()), 300);
  const b = entry(4, set(run()), 200);
  assert.deepEqual([a, b].sort(rank).map((e) => e.n), [4, 5], "same score: the shorter prompt first");
});

test("objectives reward more points, fewer words and plainer writing", () => {
  const W = { keyPointCoverage: 1, compression: 1, density: 1, style: 1 };
  const base = objectiveScore(set(run()), W).total;
  assert.ok(objectiveScore(set(run({ words: 100 })), W).total > base, "shorter");
  assert.ok(objectiveScore(set(run({ style: 0 })), W).total > base, "plainer");
  assert.ok(objectiveScore(set(run({ covered: [true, true, false, false] })), W).total < base, "fewer points");
});

test("measure() re-scores stored runs exactly as the run did", () => {
  const runs = [{ slug: "a", ...run() }, { slug: "b", ...run({ unsupported: 1 }) }];
  const plains = [{ slug: "a", ...plain }, { slug: "b", ...plain }];
  assert.deepEqual(measure(runs, plains), scoreSet([articleRow("a", plain, runs[0]), articleRow("b", plain, runs[1])]));
});
