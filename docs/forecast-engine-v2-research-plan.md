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
- Uses exact home/away score state at the league + minute-bucket level, then exact score state across leagues; if sample size remains insufficient, falls back to broader minute and market-period groups. It never treats 0-0 and 1-1 as the same context merely because their score difference is equal.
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
- Deduplicates repeated target snapshots in the same match / market / minute bucket / exact home-away score context.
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


## Current stored-probability calibration audit (read-only, 2026-12-20)

A read-only SQL audit was run against the archived `goal_radar_prediction_snapshots` table. This is a descriptive archive audit, not a clean independent-match holdout and not a deployment approval.

Deduplication used one snapshot per match / market / 5-minute bucket / score-difference context, selecting the snapshot nearest the bucket center. Stored `probability` values were interpreted as percentages and compared with the resolved boolean `outcome`.

| Market | Deduped snapshots | Distinct matches | Mean stored probability | Observed outcome rate | Absolute calibration gap | Brier |
|---|---:|---:|---:|---:|---:|---:|
| first_half_total | 176 | 18 | 34.11% | 34.66% | 0.54 pp | 0.2128 |
| first_half_home | 176 | 18 | 18.49% | 22.16% | 3.66 pp | 0.1730 |
| first_half_away | 176 | 18 | 19.38% | 21.59% | 2.21 pp | 0.1511 |
| second_half_total | 214 | 22 | 31.70% | 53.74% | 22.04 pp | 0.2623 |
| second_half_home | 209 | 22 | 17.02% | 37.80% | 20.77 pp | 0.2747 |
| second_half_away | 209 | 22 | 17.67% | 28.23% | 10.56 pp | 0.1873 |
| remaining_match | 369 | 27 | 55.60% | 58.27% | 2.67 pp | 0.2218 |

Important limitations and interpretation:

- These are repeated in-match snapshots across only 18–27 distinct matches per market. Minute buckets from the same match are correlated; the table is diagnostic only and must not be described as independent-sample accuracy.
- This calculation does not establish causal performance or a clean chronological holdout. The strict walk-forward evaluator remains the required next step.
- The second-half markets show a substantial descriptive underprediction in this archive, especially second_half_total and second_half_home. This is a red flag to investigate, not permission to apply a blanket multiplier or change the live weights.
- The archive contains 1,886 total snapshot rows; 1,530 have both an outcome and resolution timestamp. Of those outcome-bearing rows, 538 still have `resolved=false` despite a non-null outcome and resolution timestamp. The research branch's legacy-resolution handling must remain explicit and tested.
- `actual_goal_after` is null on all audited outcome-bearing rows, so the boolean `outcome` is the only populated resolution label in this archive. Validate its market-specific semantics against halftime/final scores and events before treating these metrics as authoritative.
- `p_final` is null on the audited rows; the populated stored forecast field is `probability`.

Next research step: verify the outcome resolver against final/halftime score and event timelines, then run the strict chronological walk-forward evaluator using the normalized snapshot adapter. Do not change production weights, thresholds, or prediction output until this audit is explained and a match-disjoint test supports a correction.


## Outcome-label cross-check against score boundaries (read-only, 2026-12-20)

The descriptive second-half gap was checked against independently stored halftime-state score JSON and final results. For every eligible second-half snapshot, the stored outcome matched a recomputation from final score minus halftime score and the snapshot's own `goals_so_far` baseline:

| Market | Rows checked | Distinct matches | Outcome mismatches |
|---|---:|---:|---:|
| second_half_total | 214 | 22 | 0 |
| second_half_home | 209 | 22 | 0 |
| second_half_away | 209 | 22 | 0 |

Additional boundary checks:

| Market | Rows checked | Distinct matches | Outcome mismatches |
|---|---:|---:|---:|
| first_half_total | 127 | 13 | 0 |
| first_half_home | 127 | 13 | 0 |
| first_half_away | 127 | 13 | 0 |
| remaining_match | 370 | 27 | 0 |

This supports the correctness of the stored outcome labels for the rows with the required score boundaries. It does not prove that every historical match has a complete boundary, nor that repeated snapshots are independent. The second-half underprediction signal therefore remains a genuine calibration concern in the available archive, rather than an obvious score-resolution mismatch. The next step is a strict walk-forward comparison and inspection of the live probability calculation by period/minute; do not compensate with a blanket multiplier.


## Second-half minute-bucket diagnostic (read-only, 2026-12-20)

A second descriptive audit selected one resolved forecast per match / market / 5-minute bucket. It shows that the gap is not uniform across the half: for second_half_total, the 45' bucket averaged 51.0% predicted vs 78.6% observed (14 matches), 60' averaged 45.6% vs 66.7% (15 matches), 75' averaged 30.8% vs 66.7% (21 matches), and 85' averaged 15.3% vs 31.8% (22 matches). At 90' the observed rate was 9.1% vs 4.8% predicted (22 matches).

The side markets show the same broad early/middle-half underprediction in this small archive. These per-minute rows are repeated observations from overlapping match cohorts, not independent samples; do not sum them or infer a statistically stable minute curve from them.

Code-path inspection of production server.js found:

- Second-half inputs are taken from explicit period stats when available; otherwise cumulative match stats are reduced by the captured halftime snapshot. Possession is deliberately not differenced because it is a percentage.
- The second-half time horizon uses elapsed = match minute - 45 + added time, with an expected half end of 90+ stoppage. This arithmetic appears internally consistent for ordinary second-half clocks, but provider clock normalization and actual live snapshots still need verification.
- The half-market probability is a provisional Poisson-style hazard derived from the fixed six-factor weighted xG-equivalent signal, then bounded contextual/momentum adjustments. The current archive does not persist the exact per-snapshot feature vector, so the source of the underprediction cannot be isolated from historical outcomes alone.
- Historical live calibration requires at least 100 distinct matches in a narrow probability neighborhood; the archive has only 22 distinct second-half matches per market, so this calibration gate does not correct the observed gap. No blanket probability uplift should be introduced.

Next required step: capture immutable, timestamped feature inputs (including period-vs-cumulative provenance, elapsed/remaining minutes, xG, each of the six factor inputs, event/momentum adjustments, raw probability, and displayed probability) from already-fetched provider payloads. Then run a chronological, match-disjoint backtest and compare raw vs calibrated outputs. No provider calls, paid services, production code changes, or weight changes are authorized by this research note.


## Halftime boundary verification (2026-12-20)

A follow-up source inspection verified the existing halftime guard in `server.js`:

- `hasReliableHalfTimeBoundary` accepts an explicit halftime observation (`half === 0`) or the transition from an observed halftime state to second half (`half === 2 && previousHalf === 0`).
- The halftime score/stat snapshot is captured only after that boundary is observed.
- If the feed jumps directly from first half to second half without an observed halftime state, the code does not fabricate a halftime baseline. Second-half cumulative-stat differencing therefore remains unavailable until a trustworthy halftime snapshot exists (unless the provider supplies explicit second-half period stats).
- The initial concern that the first second-half call necessarily stores second-half cumulative stats as the halftime baseline is not supported by this guard and is withdrawn.

Regression scenarios for future tests:
1. Observed 1H -> HT -> 2H: persist the halftime score and cumulative stats at HT; second-half deltas use that immutable baseline.
2. Missed HT (1H -> 2H): do not create a halftime baseline from the first 2H cumulative payload; abstain from cumulative-delta second-half forecasts.
3. Explicit provider 2H period stats with missed HT: use only those explicit period values, while preserving the missing halftime boundary in provenance.
4. Restored halftime state after process restart: verify that score and stats restore together and that second-half deltas match the uninterrupted process.

No production code or database changes were made by this verification.


## Durable result write queue (opt-in)

The backend includes a database-backed queue for final match-result writes. It is deliberately
disabled by default so existing production behavior is unchanged until the SQL is applied.

1. Apply the `goal_radar_result_write_queue` table definition at the end of this file in the
   Supabase SQL Editor. It enables RLS, revokes access from `PUBLIC`, `anon`, and
   `authenticated`, and grants table access only to the server-side `service_role`.
2. Verify the table exists and RLS is enabled. Do not add public client policies.
3. Only then set Render environment variable `SUPABASE_RESULT_QUEUE_ENABLED=true`.
4. Deploy the reviewed backend change. The server will persist a result payload before trying
   the final-results upsert, then retry due rows after refresh cycles and process restarts.

The queue uses a per-write random revision token and a 90-second database lease claimed with a conditional revision update. Concurrent Render instances cannot claim the same revision; expired leases become eligible again after a process crash. A late completion for an older result cannot delete or reschedule a newer queued result for the same match. Failed writes remain in Postgres with exponential retry scheduling (30s, 60s, 120s ... capped at 5m). The result upsert remains idempotent on `match_id`.

Do not enable the Render flag before the table exists: result persistence intentionally reports
an error rather than silently falling back to a non-durable queue.


## Exact-score context refinement (2026-12-20)

The shadow historical baseline now distinguishes the full home/away score state, not only the goal difference. For example, 0-0 and 1-1 are separate contexts. The hierarchy first attempts league + minute bucket + exact score, then minute bucket + exact score; broader minute and market-period fallbacks are used only when the configured distinct-match minimum is not met. The backtest target deduplication uses the same exact-score context and reports model version `historical-minute-exact-score-v2`.

Regression tests cover equal-goal-difference score states, separate evaluation targets, and abstention when the minimum distinct-match sample is unavailable. The latest PR-head CI run (2026-12-20, commit `5e9a6a8`) passed JavaScript syntax/backend tests and disposable PostgreSQL migration/integration tests. This remains research-only: no production rollout or live prediction changes.
