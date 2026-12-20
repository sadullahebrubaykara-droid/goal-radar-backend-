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
- The builder is now called from `server.js` after the existing merge and forecast stages. Its result is attached to the in-memory analysis as `featureObservation` only when match identity, period, clock and score pass validation.
- The observation is shadow-only and in-memory: it does not fetch providers, persist rows, or modify the six-factor model.
- Its feature vector is the already-merged live statistics object; it is not populated from final match statistics.
- Field-level provider provenance is built from independently normalized copies of the already-fetched provider payloads, in existing priority order. Unmatched fields remain unattributed.
- The proposed database table/link strategy and RLS policy remain design-only and require review before any migration.


## Field-level source attribution — research helper

The research builder now also exports `buildFeatureProvenance(features, featureSources)`. The caller supplies already-normalized per-provider feature maps in priority order. Each final feature is attributed only when a provider's supplied value exactly matches the merged value; the first matching provider wins, preserving the existing source-priority order. Missing or unmatched values remain unattributed rather than guessed. The metadata records provider, provider update timestamp, stale flag, and known cache age.

The existing `analyze()` path now builds per-provider normalized feature maps from the payloads already in memory, then attaches the field-level attribution to its analysis object. Provider requests and merge priority are unchanged. This remains research instrumentation; source attribution still needs comparison against real provider payload samples before it can be trusted for model training.


## Forecast-stage trace — research integration

The pure helper exports `buildForecastTrace()`, which keeps raw model probability, post-calibration probability, and final displayed probability separate. The live `analyze()` path now also builds an in-memory `forecastTrace` for first-half and second-half total, home, and away markets:

- Raw probability is read from each market before calibration.
- Calibrated probability is read after `calibratePrediction()` and before coherence enforcement.
- Displayed probability is read after `enforceMarketCoherence()`.
- If a stage is unavailable, it remains null; it is not inferred or converted to zero.

This trace is attached to the in-memory analysis object only. It is not yet persisted to Supabase or included in the historical snapshot ledger. The latest null-guard correction ensures an unavailable raw value stays null instead of becoming numeric zero.

Remaining integration gap:
- The live `analyze()` path now independently normalizes the already-fetched PitchAPI, SportAPI, and GOAL API payloads and attaches `statisticsProvenance` to the in-memory analysis object. Each field is attributed only when its normalized source value exactly matches the final merged value; source priority follows the existing source order.
- This is shadow-only instrumentation: it adds no provider requests and does not feed provenance back into prediction inputs. The observation builder is still not called by `analyze()`, and no feature-observation rows are written.
- No provider requests, database schema, stored snapshots, calibration rules, weights, or user-visible probability values are changed by this trace instrumentation.

Next safe step: expose normalized per-provider feature maps alongside the existing merge and prove that the merged values remain byte-for-byte equivalent before wiring any shadow capture.


## In-memory shadow observation wiring (2026-12-20)

After the existing statistics merge and forecast calculations, `analyze()` now calls the pure observation builder and attaches a validated `featureObservation` object to the in-memory analysis response. It carries the live feature vector, field-level provenance, freshness metadata, deduplication key, and six raw/calibrated/displayed market traces. Invalid or unverified match clock/score/period yields `null` rather than a fabricated observation. This path makes no additional provider calls and performs no database writes. It does not alter forecast inputs, weights, calibration, or displayed probabilities.

Next validation gate: CI plus a controlled comparison showing the original merged statistics and forecast outputs are byte-for-byte unchanged with observation instrumentation enabled; then inspect real provider payload samples for source attribution. No production persistence or deployment is enabled.

## Additive SQL migration draft (2026-12-20)

A reviewable migration draft now exists at
`supabase/migrations/20261220200000_add_live_feature_observations.sql`.

It creates the append-only observation archive with:
- A stable observation key plus revision and payload hash, allowing exact retries to be idempotent while preserving corrected payloads as separate versions.
- Verified match clock, period, score, capture time, freshness, coverage, merged features, exact period forecast inputs, per-field provenance, source metadata, and raw/calibrated/displayed forecast trace.
- A nullable foreign-key link from existing prediction snapshots to the exact observation used for that forecast.
- Match/time, period/minute, and observation-version indexes.
- RLS enabled, no public/anon/authenticated grants, and only SELECT/INSERT grants to the backend service role.

The migration is additive and does not rewrite historical snapshots or results. The existing application does not yet write to this table or populate the snapshot link. Revision assignment and payload hashing must be implemented and tested in the backend before capture can be enabled. No production migration has been applied; the SQL remains a PR review artifact.

### Idempotent revision acceptance

The migration now includes a service-role-only RPC,
`insert_goal_radar_live_observation(observation_key, payload_hash, observation)`.
It takes a transaction-scoped advisory lock per observation key, returns the existing row for an identical hash, and assigns the next revision for changed content. It never updates or deletes an earlier observation. The helper in `research/feature-observation.js` creates a deterministic SHA-256 fingerprint from recursively key-sorted JSON; `capturedAt` is excluded from the fingerprint so a retry of unchanged data does not create a new revision merely because the poll time changed.

The RPC and helper are not yet called by the live server. Before enabling capture, the backend still needs a separately tested persistence adapter, snapshot-link handling, failure/backpressure behavior, and a shadow comparison proving no effect on forecast outputs.

### Isolated persistence adapter (not enabled in live traffic)

A separate module, `research/live-observation-store.js`, now wraps the RPC contract. It:
- Computes the deterministic envelope and sends one authenticated RPC call.
- Reattaches the original capture timestamp to the JSON payload while keeping it out of the content hash.
- Validates the acknowledgement (observation ID, positive revision, matching hash).
- Propagates transport/database errors so a future caller can retain and retry rather than silently dropping data.

Unit tests cover first insert, identical retry, invalid input (no RPC call), missing transport, database timeout propagation, and malformed acknowledgements. This module is deliberately not imported by `server.js`; live forecast output and production writes remain unchanged. The database RPC itself still needs execution against a disposable PostgreSQL/Supabase test project before any production migration is considered.

### Migration validation hardening

The observation RPC migration was rewritten after a structural review found authorization statements accidentally embedded inside the PL/pgSQL function body. The corrected migration now has one explicit transaction, a properly delimited function body, required-field/type/range checks before casts, per-key advisory locking, idempotent same-hash acknowledgement, and service-role-only grants. A Node structural test guards transaction/function boundaries, validation coverage, append-only uniqueness, RLS, and grants.

The structural test is not a substitute for executing the migration on PostgreSQL. No SQL migration has been applied to the production Supabase project; a disposable PostgreSQL validation remains required before any production approval.

### Disposable PostgreSQL integration verification

CI now provisions an isolated PostgreSQL 16 service, creates only the minimum Supabase-like roles and the pre-existing snapshot-table stub, applies this migration, and executes the RPC as `service_role`. The integration assertions cover first insert, same-hash retry returning the original row, changed-hash revision increment, rejection of a missing required field, table RLS, and function/table grants. This job does not connect to or modify the production Supabase project.

### Backend opt-in integration (disabled by default)

The backend now has a guarded call site for the archive writer. It is activated only when `SUPABASE_LIVE_OBSERVATION_ARCHIVE_ENABLED=true` and Supabase service-role connectivity is configured. The flag defaults to false. Writes are asynchronous, bounded/deduplicated per process, and failures are logged without blocking or changing forecast calculations. The call site strips the observation key from the JSON payload and sends the exact captured feature/forecast trace through the RPC adapter.

Do not set this flag until the migration has been separately approved and applied to the target database. No Render environment variable was changed and the live feature remains off.
