# Live Feature Capture — Research Schema Proposal

Status: design only. No database migration has been applied and no production rows have been changed.

## Why capture is required

The current results archive contains 199 result rows (2026-12-18 through 2026-12-20), but only 79 have non-empty statistics and 103 have at least one stored event. The results table has no dedicated league column. Only 39 distinct matches currently have forecast snapshots.

Most importantly, final statistics are not the in-play statistics that were visible when a forecast was issued. They must not be used as historical live features.

## Proposed observation table

Create `public.goal_radar_live_observations` only after the migration has been reviewed and approved.

Suggested columns:

- `id` uuid primary key
- `match_id` text not null
- `period` smallint not null (1 or 2)
- `minute` integer not null
- `added_minute` integer not null default 0
- `home_score`, `away_score` integer not null
- `league` text nullable (unknown stays null)
- `feature_schema_version` text not null
- `captured_at` timestamptz not null
- `provider_updated_at` timestamptz nullable
- `provider_source` text nullable
- `is_stale` boolean not null
- `metric_coverage` numeric not null
- `features` jsonb not null

A uniqueness key should prevent duplicate observations for the same match, period, minute bucket, score, and schema version. A separate `observation_id` reference on forecast snapshots can link each published forecast to the exact feature observation. If altering the existing snapshot table is undesirable, use a narrow link table keyed by snapshot id instead.

## Feature payload

Store actual values, not model-normalized or inferred values. Missing metrics remain JSON null, never zero.

- Base six: xG, shots on target, total shots, dangerous attacks, attacks, possession.
- Side splits: home and away values where the provider actually supplies them.
- Context: corners, yellow cards, red cards, big chances.
- Provenance: per-source freshness and field coverage.

Keep the existing weights unchanged: xG 50%, shots on target 25%, total shots 15%, dangerous attacks 7%, attacks 2%, possession 1%. Event/context fields remain bounded context, not extra base weights.

## Capture rules

1. Reuse provider responses already fetched by the backend; do not add provider calls or increase API spend.
2. Capture only when the match clock and score are verified.
3. Preserve the exact provider timestamp and stale/fresh status.
4. Capture observations independently of whether a directional prediction is published, so abstentions can also be evaluated.
5. Deduplicate observations by match, period, minute bucket, score, and feature schema version.
6. Never backfill an old in-play feature vector from final statistics.
7. Retain immutable observations; a correction creates a new versioned record rather than rewriting what was known at forecast time.

## Validation and privacy

- RLS must be enabled because this table is in the exposed `public` schema. Do not grant public client access; backend service access only.
- Add indexes on `match_id, captured_at`, `period, minute`, and the uniqueness key.
- Check table growth and retention before enabling production capture.
- Validate a sample against provider payloads before using it for training.

## Model use

The historical minute/score baseline can be prototyped from existing eligible snapshots and verified outcomes, but sample counts must be displayed and sparse contexts must abstain. A live-stat-adjusted model must wait until the new observation archive has a sufficiently large chronological, match-disjoint holdout.

No threshold, confidence label, or claimed accuracy should be chosen from the current 39-match snapshot archive.


## Research implementation added (2026-12-20)

A pure, non-persistent builder now exists at `research/feature-observation.js`, with unit cases in `test/feature-observation.test.js`.

It validates match identity, period, clock, score and capture timestamp; preserves missing feature values as null; rejects invalid numeric values and possession outside 0–100; retains provider/source timestamps and stale flags; reports base-feature coverage; and builds a stable five-minute deduplication key from match, period, score and schema version.

Important limits:
- This helper is not imported by `server.js` and is not connected to the live analysis path.
- It does not fetch providers, persist rows, or modify the six-factor model.
- Its input feature object must be the already-normalized values actually visible at capture time. Callers must not populate it from final match statistics.
- Provider provenance is currently supplied as metadata by the caller; field-level provider attribution still needs to be wired from the existing source merge path before production use.
- The proposed database table/link strategy and RLS policy remain design-only and require review before any migration.


## Field-level source attribution — research helper

The research builder now also exports `buildFeatureProvenance(features, featureSources)`. The caller supplies already-normalized per-provider feature maps in priority order. Each final feature is attributed only when a provider's supplied value exactly matches the merged value; the first matching provider wins, preserving the existing source-priority order. Missing or unmatched values remain unattributed rather than guessed. The metadata records provider, provider update timestamp, stale flag, and known cache age.

This is deliberately not yet wired into `analyze()`: the current merge functions parse provider payloads internally and do not expose per-provider normalized feature maps. The next integration task is to extract those maps alongside the existing merge without changing its values or provider request behavior. This helper does not itself prove the correctness of source attribution until that caller wiring is tested against real captured payloads.


## Forecast-stage trace — research helper

The helper also exports `buildForecastTrace()`, which stores three explicitly supplied stages separately for each market: raw model probability, post-calibration probability, and final displayed probability after coherence adjustments. Values outside 0–100 or missing values remain null; the helper does not infer missing stages.

The current production path still needs an integration change before these fields can be populated:
- Total-goal markets expose a `raw` probability before calibration.
- Home/away markets currently expose only their rounded pre-calibration `olur` value, not an unrounded raw probability.
- Calibration can change `olur`; market coherence can change home/away `olur` again.
- `saveSnapshot()` currently persists only the final `olur` value as `probability`, so the historical archive cannot separate model error from calibration/coherence changes.

The safe next code change is to add explicit raw probabilities for all three markets, then pass a trace through the analysis object and research capture. Do not change the user-visible values or calibration rules while adding this instrumentation.
