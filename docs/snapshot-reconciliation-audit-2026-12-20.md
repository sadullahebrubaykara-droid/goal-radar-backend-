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

- Results table query: 198 rows in the initial count. A subsequent grouped status query returned 195 finished, 2 canceled and 2 postponed rows (199 total), indicating the live table changed between reads or a count discrepancy that should be rechecked in a single consistent transaction before any repair.
- Snapshot records cover 39 distinct matches in the six half markets.
- 722 six-market snapshots had `resolved = true` and non-null `outcome`.
- 405 snapshots had non-null `outcome`, non-null `resolved_at`, but `resolved` not true.
- 75 snapshots had no outcome and `resolved` not true despite a matching result row.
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

1. Re-run counts in one consistent SQL statement/transaction.
2. Export a read-only row-level reconciliation report for the 405 and 75 groups.
3. Confirm the exact halftime-state data source and coverage for each finished match.
4. Add a deterministic unit test for stale write ordering and the persisted `resolved` flag.
5. Only after approval, repair the 405 boolean flags where `outcome` and `resolved_at` are both present and row-level checks pass.
6. Keep all 75 unresolved rows pending until a valid result boundary exists.
7. Start capturing versioned in-play feature snapshots for new forecasts, using already-fetched provider data only.

## Guardrails

- No production data was changed.
- No new provider or API spend.
- No live prediction formula, factor weight, app UI, or provider priority was changed.
- Do not include repeated snapshots from the same match as independent samples in calibration or train/test splitting.
