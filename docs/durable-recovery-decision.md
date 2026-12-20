# Durable Recovery Decision — Live Observations and Prediction Snapshots

## Status

Research-only engineering decision for PR #52. This document does not change production configuration, apply a database migration, or enable either archive writer.

## Current guarantees

The current branch has two bounded, process-local recovery buffers:

- Live feature observations: up to 1,000 pending keys, coalesced by observation key. A newer successful observation supersedes an older failed payload for the same key.
- Prediction snapshots: up to 1,000 pending row IDs, with retry serialization intended to prevent stale writes from overwriting newer in-memory state.

Both buffers are lost when the Node process exits or the Render instance is replaced. Queue overflow is counted, not durably retained. Graceful shutdown attempts a bounded drain, but cannot guarantee completion when the destination is unavailable or the shutdown deadline expires.

The health endpoint must continue to label these queues as process-memory-only. Do not describe them as durable or lossless.

## Why a Supabase retry table is not a complete durable spool

A queue table and the observation archive table hosted by the same Supabase project share the same database, network path, credentials, and availability failure domain. If the project is unavailable, the application cannot write either the primary archive row or its retry-queue row. A second table can preserve work across application restarts only after the enqueue transaction has successfully reached Supabase; it cannot protect observations during a Supabase outage.

A separate free hosted database or queue would introduce another provider, credentials, operational dependency, and potentially a usage limit. No such service is approved for this project, and the current budget target is $0/month.

## Options

### A. Existing process-local bounded queue (current research branch)

- No additional provider or recurring cost.
- Recovers transient write failures while the process remains alive and Supabase becomes available again.
- Loses pending entries on process replacement and can reject new entries at capacity.
- Appropriate only as best-effort recovery, with visible counters and explicit limitations.

### B. Render persistent disk spool

- A local append-only journal could survive application restarts when attached to a persistent disk.
- Requires verifying that the deployed service/plan supports an attached persistent disk and accepting any associated cost or instance constraints.
- Must use atomic append/checkpoint semantics, bounded disk usage, checksums, replay idempotency, and crash-recovery tests.
- Not approved under the current $0/month constraint unless actual account capability and cost are verified first.

### C. Supabase-backed durable retry queue

- Can preserve queued writes across application restarts after the enqueue RPC succeeds.
- Does not protect against Supabase/network outages because the queue and destination share the same failure domain.
- Requires a separate migration, service-role-only RPCs, leases, retry/backoff, idempotent replay, retention/cleanup, and operational monitoring.
- Could be useful for application restarts and target-table-specific failures, but must not be advertised as outage-proof.

## Recommended next step

Keep option A explicitly best-effort and do not add a second database table merely to call the system durable. Before implementing option B or C, verify the actual hosting capability and cost, then choose the failure modes the project needs to survive.

Until then:

1. Keep archive writing disabled by default and isolated from forecast calculation.
2. Keep the process-local pending/capacity/rejected/recovered counters in health output.
3. Alert or log when pending entries are rejected or remain queued.
4. Preserve idempotent observation keys and database-side payload-hash deduplication.
5. Do not change the live prediction formula, weights, displayed probabilities, or Android UI as part of persistence work.
6. Do not apply migrations, enable Render environment flags, or deploy this branch without explicit approval.

## Acceptance criteria for a future durable spool

- Survives forced process termination and instance restart.
- Replays queued records without creating duplicate logical observations.
- Never overwrites a newer revision with an older payload.
- Has bounded storage, explicit overflow behavior, and observable queue age/depth.
- Handles partial batches and crashes between write acknowledgement and local acknowledgement.
- Includes automated crash/replay tests and a documented recovery procedure.
- Has a verified $0/month operating path or explicit user approval for any cost.
