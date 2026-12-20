# Forecast Engine V2 — Research Plan

## Status

Research-only plan. This branch is isolated from `main`. No production code, live prediction behavior, provider configuration, or database rows are changed by this document.

## Audit findings (2026-12-20)

Read-only inspection of the current backend and Supabase data found:

- The current live half-market implementation is a Poisson-style hazard calculation driven by the six existing weighted live-stat factors. It is not yet a historical minute/score baseline model.
- The six existing weights are preserved: xG 50%, shots on target 25%, shots 15%, dangerous attacks 7%, attacks 2%, possession 1%.
- Current snapshots store minute, added time, score, goals-so-far, probability, outcome and resolution state, but do not store the raw in-play statistics used to generate the probability. The results table stores final statistics, which cannot reconstruct the exact in-play state at earlier minutes.
- Read-only database counts: 198 result rows; snapshots span 39 distinct matches. Across the six half markets, 722 rows are marked resolved, 405 rows have a non-null outcome while `resolved` is not true, and 75 rows have neither a resolved outcome nor an outcome despite a matching final-result row.
- This means calibration metrics calculated directly from the current records would be unreliable until resolution-state consistency and missing halftime/final-result reconciliation are understood.
- Preliminary probability-bin checks show instability, but repeated snapshots from the same matches are not independent observations. These figures must not be presented as model accuracy or used to tune thresholds.

## Historical data coverage check (2026-12-20)

A fresh read-only check after the initial audit found:

- 199 completed-result rows spanning 2026-12-18 through 2026-12-20.
- The results table has no dedicated league column.
- Only 79 of 199 result rows contain a non-empty statistics object.
- Only 103 of 199 result rows contain at least one stored event.
- 39 distinct matches have prediction snapshots.
- The snapshot archive contains 617 first-half market rows, 714 second-half market rows, 448 remaining-match rows, and 33 halftime-state rows.

Interpretation:

- The archive is too small and too incomplete to train or validate a robust league/team-specific live model today.
- A simple minute/score baseline can be prototyped from eligible snapshots joined to final results, but it must expose sample counts and abstain for sparse contexts.
- Do not treat repeated snapshots from one match as independent samples. Group train/test splits by match.
- Missing league metadata must remain unknown; do not infer league labels from team names.
- The 79 result rows with statistics are not historical in-play features. They must never be joined to earlier snapshots as though those final statistics were available at forecast time.

Immediate consequence: build the baseline in research mode with strict sample gating, but do not expect it to publish signals from the current archive. Begin capturing real-time feature vectors for future forecasts using already-fetched provider responses. Reassess the minimum capture window only after coverage has grown.

## Target architecture

### 1. Historical baseline model

Estimate the probability of at least one additional goal in the remaining period from historical observations conditioned on:

- competition / league;
- match minute and added time;
- current score and score difference;
- home/away context and team-strength priors;
- period (first half or second half);
- remaining time.

Use a hierarchical approach: competition-level priors first, then team-specific adjustments only when sample counts support them. Shrink sparse team estimates toward the competition prior. Do not use future match information or final statistics as if they were known at forecast time.

### 2. Live-statistics adjustment

Keep the existing six weights unchanged. Treat live statistics as a bounded adjustment to the historical baseline hazard, not as an unrelated second probability that is averaged blindly with it.

- Use only provider fields actually available at forecast time.
- Track metric coverage and freshness.
- Do not synthesize xG from shots.
- Avoid double-counting correlated signals.
- Keep the existing event/context adjustments bounded and separately measurable.

### 3. Confidence and abstention gate

Do not publish a directional OLUR/OLMAZ signal unless all configured checks pass:

- sufficient historical sample size for the relevant period/score/minute context;
- adequate and fresh live-stat coverage;
- validated out-of-sample calibration in the applicable probability band;
- acceptable model stability since the previous snapshot;
- no unresolved score/clock/event inconsistency.

Otherwise return a neutral state such as “Güvenilir tahmin için veri yetersiz.” Thresholds must be learned and validated from data, not guessed.

### 4. Immutable forecast ledger

Every published forecast is an immutable observation containing:

- model/version identifier;
- match, period, minute and added time;
- score and goals-so-far baseline;
- raw probability and displayed probability;
- raw live-stat payload or a versioned compact feature snapshot;
- data source, freshness and metric coverage;
- confidence/abstention decision;
- creation timestamp.

A goal or material event creates a new forecast record. It never edits the probability or baseline of an earlier published forecast.

### 5. Outcome resolution and auditability

Resolve each forecast against the correct remaining-period outcome using its own baseline score. Resolution must be idempotent. A row with a non-null outcome must never remain logically unresolved; a missing final or halftime score must remain pending rather than being labelled a miss.

Before repairing historical rows, produce a dry-run reconciliation report and verify each market's halftime/final score source. Do not bulk-update production rows until the mapping is proven.

### 6. Evaluation

Evaluate on chronological, match-disjoint holdouts. Keep all snapshots from a match in the same split to prevent leakage.

Report, separately by market and probability band:

- Brier score and log loss;
- reliability / calibration curve;
- observed event rate versus predicted probability;
- sample count and distinct match count;
- abstention rate and coverage;
- comparison against a simple historical baseline and the current model.

Do not claim a target accuracy such as 90% unless it is independently demonstrated on a sufficiently large untouched test set.

## Shadow baseline prototype status (2026-12-20)

A standalone research module now exists at `historical-baseline.js`. It is not imported by the production server and cannot affect live predictions.

The prototype:
- Uses the same prediction market only; it does not mix first-half, second-half, or remaining-match outcomes.
- Requires an explicit forecast `asOf` timestamp and excludes observations whose forecast or resolution occurred at/after that time.
- Excludes the target match from its own reference sample.
- Deduplicates repeated snapshots to one observation per match and context, choosing the observation closest to the queried minute.
- Falls back from league + minute bucket + score difference to broader minute/market groups.
- Applies a caller-supplied shrinkage strength and minimum distinct-match count; neither parameter has an unvalidated default.
- Returns no probability when the chosen sample does not meet the caller's minimum.

The current archive has only 18 distinct matches with first-half resolved forecasts, 22 with second-half resolved forecasts, and 27 with remaining-match resolved forecasts. The module is therefore a logic prototype, not evidence of predictive performance. It must be evaluated with chronological, match-disjoint splits before any threshold is selected.

CI run 479 passed JavaScript syntax checks and the complete backend test suite. Production smoke was skipped because this is a research-only branch.

## Walk-forward evaluation prototype status (2026-12-20)

A standalone evaluator now exists at `historical-backtest.js`. It is research-only and is not imported by the production server.

For every eligible target observation, it:
- Uses the target forecast's creation time as `asOf`.
- Trains only on observations whose outcomes were resolved strictly before that time.
- Excludes every observation from the target match.
- Deduplicates repeated target snapshots in the same match / market / minute bucket / score-difference context.
- Reports forecast count, distinct match count, abstentions, coverage, Brier score, log loss, observed rate, mean predicted probability, and calibration gap by market and minute bucket.
- Explicitly warns that observations from different minute buckets in the same match remain correlated; confidence intervals require match-clustered resampling.

The latest research-branch CI run passed JavaScript syntax checks and the full backend test suite. Production smoke was skipped because the PR remains a draft and is not deployed.

## Data collection prerequisite

The current historical data cannot reconstruct old in-play feature states. Starting with a future capture window, persist the live statistics already fetched by the backend alongside each forecast (or in a linked observation table). Reuse existing provider responses; do not add provider calls or increase API spend just for research.

A minimum capture window must be accumulated before training a feature-rich historical live model. In the meantime, a simpler minute/score/competition baseline may be tested using only fields genuinely available in historical snapshots and completed results.

## Implementation sequence

1. Build a read-only reconciliation report for snapshot/result consistency.
2. Verify halftime score capture and fix resolution-state logic in tests.
3. Add versioned in-play feature capture using already-fetched live data.
4. Implement the historical baseline as a separate, shadow-only module.
5. Add chronological, match-disjoint backtests and calibration reports.
6. Compare baseline, current model and combined model without changing live output.
7. Add an abstention gate only after its thresholds pass out-of-sample tests.
8. Enable shadow monitoring, then request explicit approval before any production rollout.

## Non-goals and invariants

- No OpenAI/LLM predictions.
- No provider replacement or new paid API.
- No change to the six existing factor weights.
- No redesign of the current Android UI.
- No production database repair or live behavior change as part of this research branch.
