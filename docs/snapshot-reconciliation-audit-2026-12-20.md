# Snapshot Reconciliation Audit — 2026-12-20

Read-only audit of production Supabase project `tqbkdafqozioabjfdutc`. No rows were modified.

## Schema facts

The snapshot table stores:
- match, teams, league, market, half;
- minute and added minute;
- score and `goals_so_far`;
- `probability`, `p_raw`, `p_final`;
- `outcome`, `resolved`, `resolved_at`;
- prediction phase and creation timestamp.

It does **not** store the raw live-stat feature vector used for each forecast. The results table stores final match statistics and events, not historical in-play statistics at each forecast minute.

## Current read-only counts

Counts can move while production continues receiving matches; these are point-in-time observations.

- Single-statement consistent count: 199 result rows — 195 finished, 2 canceled and 2 postponed.
- Snapshot records cover 33 distinct matches in the six half markets at the consistent-count query.
- 722 six-market snapshots had `resolved = true` and non-null `outcome`.
- 405 snapshots had non-null `outcome`, non-null `resolved_at`, but `resolved` not true.
- 150 snapshots had no outcome and `resolved` not true: 75 had a matching result row and 75 had no result row. Of the 75 with a result, 32 belonged to finished matches with no halftime-state snapshot, and 43 belonged to canceled/postponed matches.
- The 405 inconsistent rows span 12 matches in the grouped market breakdown. Examples include Osasuna–Villarreal, Ascoli–Modena, Club Brugge NXT–Francs Borains, and others.
- The pending rows include matches with no result record yet, canceled matches, and finished matches where a halftime-state snapshot is missing or the result/score data is incomplete.

## Interpretation

### A. 405 outcome + resolved_at + resolved=false

In current backend code, the resolver sets `outcome`, `resolved=true`, and `resolvedAt` together. The database rows with an outcome and resolution timestamp but a false resolved flag are consistent with a stale/older upsert overwriting the newer resolved flag, rather than an absent outcome calculation.

This is a strong candidate for a metadata-only repair, but it is **not executed**. Before repair, produce a row-level dry-run export and verify each row's market baseline and result boundary. Then obtain explicit approval.

### B. 75 rows with no outcome

These must not be marked false automatically. A missing result or halftime boundary is not a no-goal event. For finished matches, verify the halftime state and final score source first. Canceled/postponed matches should be excluded from scored calibration, not labelled misses.

### C. Historical features are insufficient for full model reconstruction

The database has final match stats, but not the live stats at each snapshot's minute. Therefore the current archive cannot reproduce the exact in-play feature state that generated each old forecast. Do not train a live-stat model by joining final statistics to earlier snapshots; that would introduce look-ahead leakage.

## Safe next actions

1. Export a read-only row-level reconciliation report for the 405 mismatched rows and the 150 no-outcome rows.
2. Confirm the exact halftime-state data source and coverage for each of the 32 finished matches without a halftime snapshot.
3. Add a deterministic unit test for stale write ordering and the persisted `resolved` flag.
4. Only after approval, repair the 405 boolean flags where `outcome` and `resolved_at` are both present and row-level checks pass.
5. Keep all 150 no-outcome rows pending: do not convert missing results, missing halftime boundaries, canceled or postponed fixtures into misses.
6. Start capturing versioned in-play feature snapshots for new forecasts, using already-fetched provider data only.

## Guardrails

- No production data was changed.
- No new provider or API spend.
- No live prediction formula, factor weight, app UI, or provider priority was changed.
- Do not include repeated snapshots from the same match as independent samples in calibration or train/test splitting.


## Follow-up: missing halftime-state investigation

Current backend code creates the halftime-state snapshot only when `hasReliableHalfTimeBoundary(half, previousHalf)` is true. That helper accepts either an explicitly observed halftime period (`half === 0`) or an observed transition from halftime (`previousHalf === 0`) into the second half. If a provider feed jumps directly from first-half status to second-half status without an observed halftime state, the backend intentionally refuses to infer the halftime score.

A read-only inspection of the two finished matches responsible for the 32 pending finished-match rows found:

- İstanbulspor–Sivasspor: final 3–0, 19 events, three goal events at minutes 47, 56 and 81. This suggests a 0–0 halftime score, but event completeness must be verified before using it as a repair source.
- Almere City FC–Vitesse: final 0–1, zero stored events. The halftime score cannot be reconstructed from the stored result row.

This confirms the 32 rows represent two matches, not 32 separate matches. It also confirms that missing halftime state is not safe to fill uniformly from final scores. A future resolver may use a verified halftime score from an authoritative period result or a complete, ordered event feed; otherwise it must leave the markets pending.

## Root-cause direction

The strict halftime boundary check is a likely explanation for the two missing state snapshots, but provider status-transition logs for those historical matches are unavailable in the current result table. Treat this as a code-path explanation, not a proven provider incident. A future fix should add explicit tests for a skipped halftime status and only recover the boundary from independently verified evidence.


## Follow-up: refreshed production snapshot counts (2026-12-20 14:07 UTC)

A second read-only, single-statement query was run against the live snapshot table after the initial audit. This is a newer point-in-time count; it does not overwrite or reinterpret the earlier audit.

- 2,716 total market snapshot rows across the six half markets plus remaining-match.
- 54 distinct matches represented in those markets.
- 1,717 rows have both a boolean outcome and `resolved_at` with `resolved = true`.
- 538 rows have both a boolean outcome and `resolved_at`, but `resolved` is not true.
- 505 rows have no outcome and are not marked resolved.
- Newest snapshot timestamp observed: 2026-12-20 14:07:12 UTC.

Resolved-evidence coverage by market (repeated snapshots are still clustered within matches):

| Market | Snapshot rows | Matches represented | Distinct matches with outcome + resolved_at | Mean predicted % | Row-weighted observed % |
|---|---:|---:|---:|---:|---:|
| first_half_total | 335 | 41 | 29 | 32.4 | 42.5 |
| first_half_home | 360 | 43 | 29 | 18.4 | 28.2 |
| first_half_away | 360 | 43 | 29 | 16.3 | 24.0 |
| second_half_total | 337 | 38 | 29 | 33.1 | 59.6 |
| second_half_home | 326 | 35 | 29 | 18.9 | 38.5 |
| second_half_away | 326 | 35 | 29 | 17.3 | 35.1 |
| remaining_match | 672 | 54 | 34 | 61.3 | 66.0 |

The row-weighted observed rates above are descriptive diagnostics only. They are not calibration estimates: the same match contributes multiple correlated snapshots, and the exact live feature vector was not persisted. In particular, the second-half gap is a reason to investigate period boundaries, feature freshness, and market resolution—not a basis for applying a blanket probability multiplier or changing the six production weights.

The current sample remains below the research baseline's default 100-distinct-match minimum for every market. The historical baseline must therefore abstain rather than publish a probability. The 538 stale resolution flags are candidates for a carefully checked metadata-only reconciliation, but no database repair was run. The 505 pending rows remain unresolved; no missing outcome was converted to a miss.

No production rows, schema, provider calls, weights, or live prediction outputs were changed by this follow-up.


## Follow-up: non-scorable canceled-match exclusion (2026-12-20)

A read-only status join was run against the current snapshot and result tables:

- The 538 rows with outcome + resolved timestamp + `resolved = false` belong to 21 matches: 533 rows across 20 finished matches and 5 rows from one canceled match (Basel–FC Zürich).
- That canceled match has 98 total snapshots: 49 already have `resolved = true` with an outcome, 5 have an outcome and timestamp but `resolved = false`, and 44 have no outcome.
- Therefore a stale-flag repair alone is not sufficient. Canceled, postponed, and abandoned matches must be excluded from historical baseline and walk-forward samples even if a snapshot already has `resolved = true`.
- Startup metadata reconciliation now skips non-scorable result statuses, and result reconciliation does not resolve snapshots for those matches.
- The research baseline and walk-forward evaluator now require the result-status list and derive excluded match IDs from canceled/cancelled, postponed, and abandoned statuses. The baseline also requires `resolved = true` after reconciliation; an outcome plus timestamp with a stale false flag is not independently sufficient.
- No production database rows were modified. The 49 already-resolved canceled-match rows remain untouched in storage and must be excluded at analysis time.

This is a data-eligibility safeguard, not a probability adjustment. It does not change the six live-stat weights or production prediction outputs.
