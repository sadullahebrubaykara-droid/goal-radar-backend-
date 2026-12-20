# Snapshot persistence recovery design

Status: research only; no production configuration or schema changes.

## Current write path

- A forecast snapshot is added to the process-local `predictionHistory` and sent to Supabase.
- Per-snapshot writes are serialized by ID and pass through the global concurrency limiter and bounded pending-write limiter.
- A failed single-row or batch write is coalesced by snapshot ID into a process-local recovery buffer (maximum 1,000 unique IDs).
- Fixture and live refresh loops attempt to drain up to 50 buffered rows.
- The buffer is visible through `/health`, including its pending count, capacity, and rejected count.
- At startup, the server restores persisted snapshots and completed results, then reconciles unresolved snapshots against confirmed finished results.

## Failure boundaries

| Failure | Current recovery | Remaining risk |
| --- | --- | --- |
| Transient request timeout / 5xx while process stays up | Retry up to three times, then bounded recovery buffer and later refresh drain | Recovery buffer can fill |
| Supabase unavailable for several refresh cycles | Rows remain buffered and are retried on later refreshes | Buffer is memory-only |
| Process restart while Supabase is healthy | Restore snapshots and results from Supabase | No known gap for rows already committed |
| Process restart while uncommitted rows remain in memory | No durable local copy on the current service configuration | Those exact historical forecast observations cannot be reconstructed reliably |
| Recovery buffer reaches capacity | Existing IDs coalesce; new unique IDs are rejected and counted | Rejected unique rows require independent reconciliation |

## Why a Supabase outbox alone does not solve a Supabase outage

A database-backed outbox is durable only after the database accepts the enqueue operation. If the same Supabase instance is unavailable, the application cannot write the snapshot or its outbox record. A table in the same database improves retry scheduling and restart recovery after successful enqueue, but it does not protect the initial write against a database outage.

## Viable next steps

1. Keep the current bounded in-memory recovery as a best-effort transient-failure mitigation.
2. If a persistent Render disk becomes available, evaluate a small append-only local spool with atomic append, bounded size, fsync policy, replay, compaction, and corruption recovery. Confirm the service plan and disk mount before implementing it.
3. Alternatively, use an independently operated durable queue/object store. This adds an external dependency and must be assessed against the project's zero-monthly-cost constraint.
4. A Supabase outbox may still be useful for durable retries after successful enqueue, but must be paired with an independent first-hop spool if it is expected to cover Supabase outages.

## Correctness requirements before enabling a durable spool

- Preserve the complete snapshot payload and stable snapshot ID.
- Coalesce updates by ID without allowing an older unresolved row to overwrite a newer resolved row.
- Replay writes idempotently using the existing upsert key.
- Do not acknowledge/remove a spool record until the database confirms the write.
- If the write succeeds but the acknowledgement is lost, replay must be harmless.
- Bound disk usage and expose queue depth, oldest age, rejected writes, replay attempts, and corruption events.
- Do not silently discard records when full; apply backpressure or surface a hard error.
- Test process restart, partial writes, duplicate replay, database outage, and disk-full behavior.

## Decision

Do not claim restart-safe snapshot recovery until an independent durable first-hop store is configured and tested. No production migration, paid storage, Render disk, or deployment is authorized by this research change.
