# Criteria log

Every change to `targets`, `screening`, `objectives` or `publication` in `slopfree.config.json` gets an entry here: what changed and why. CI refuses a change without one. Thresholds are never relaxed automatically.

## 2026-11-27: first targets

- **Targets** (goals for every candidate, not gates): key points kept ≥ 75%, at least 10% shorter than the plain summary, 0 unsupported claims, 0 em dashes, no more AI-style phrases than the plain summary.
- **Screening** (ranks candidates on a few articles, judged by the cheap judge): key points ≥ 60%, ≥ 5% shorter, ≤ 2 unsupported, 0 em dashes, ≤ 2 more AI-style phrases than plain.
- **Objectives**: key points, compression, density and style, weighted 1 each. A first guess, to be tuned against reader results.
- **Publication** (mandatory before readers see a summary): 0 unsupported claims, graded by the other model family, and a clean moderation check.

Why: the old gate compared against the plain summary on several noisy ratios and a per-article floor, and no candidate (or golden) passed. Targets now rank candidates and the best goes to readers, who decide. The distance from each threshold is recorded every week, golden included, so these numbers can be set from real data.
