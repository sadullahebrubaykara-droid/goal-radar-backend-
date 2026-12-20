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

## Firestore first-hop spool evaluation (2026-12-20)

Status: feasibility assessment only; no Firebase configuration, credentials, or production data changed.

### Read-only production volume sample

A read-only query against the existing Supabase project measured the trailing 24 hours:

- New forecast snapshot rows (created_at): 3,858.
- Rows with a resolution timestamp (resolved_at) in the same window: 3,498.
- Distinct matches represented among newly created rows: 80.

A first-hop Firestore spool that writes each new snapshot and each later resolution update before attempting the corresponding Supabase write would therefore require approximately 7,356 Firestore document writes per 24 hours (3,858 new rows + 3,498 resolution updates). If each successful transfer is acknowledged by deleting its spool document, deletes would be of a similar order. This is an estimate, not an exact billing counter: repeated corrections, retries, halftime-state records, and other Firebase workloads can increase usage; the resolved-row count records rows with a recent resolution timestamp, not every update event.

### Free-tier fit and prerequisites

- Firestore Standard free quota currently lists 20,000 document writes/day, 20,000 deletes/day, 50,000 reads/day, 1 GiB stored data, and 10 GiB/month outbound transfer. The free quota applies to only one database per project; TTL deletes, PITR, backups, restores, and clones are not included. See https://firebase.google.com/docs/firestore/quotas and https://firebase.google.com/docs/firestore/pricing.
- The measured write estimate is below the free daily write quota, but does not establish headroom for peak match days or unrelated Firestore traffic. Usage must be monitored before enabling the spool.
- The project must already have, or be provisioned with, its one free-tier-eligible Firestore database. Do not create or change Firebase resources without explicit approval.
- The backend currently constructs OAuth JWTs for Firebase messaging and Identity Toolkit; the requested Firestore Datastore scope is not present. The service account also needs a least-privilege Firestore IAM role (for example, roles/datastore.user).
- Historical Render logs reported a private-key PEM validation failure for the service-account credential. Do not reuse or alter that credential until its format and authorization are securely verified. Never log or expose the private key.

### Decision

Firestore remains a plausible $0 first-hop candidate at the observed volume, subject to confirming the free database is available, validating service-account access, and monitoring actual quota use with a safety margin. The spool must write to Firestore before acknowledging the snapshot to the in-memory path, replay idempotently to Supabase, and delete only after Supabase confirms the matching revision. If Firestore is unavailable or its quota is exhausted, the system must surface backpressure rather than silently claim durability. No implementation, Firebase console change, credential change, migration, deployment, or production row mutation is authorized by this assessment.
