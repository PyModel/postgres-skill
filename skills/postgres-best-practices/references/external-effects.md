# External effects, retries and current job ownership

Persist a unique (workspace, operation, idempotency_key) record in the same database transaction as the domain change and outbox row. Store a canonical request digest covering amount, currency, target and other immutable inputs. Reuse with the same digest returns the existing outcome or pending status. Reject a different digest. Retain keys through the full retry and reconciliation horizon.

A lost COMMIT response is an unknown outcome. Reconnect to the authoritative writer and resolve the same key; use the unique constraint to serialize a concurrent retry. Keep an accepted order durable while its payment status is unknown. Record provider account, stable provider idempotency key and external reference. A timeout after submission goes to reconciliation by key/reference or authenticated webhook. Only retry under the provider's documented deduplication window. Route ambiguous or expired operations for investigation before resubmission.

Insert outbox events with stable IDs. Consumers insert (consumer, event_id) in their inbox with a unique constraint **in the transaction that applies the effect**, then acknowledge after commit. Roll back both on failure. For another network effect, record the next intent and reconcile that provider separately. Use monotonic versions or explicit transition guards for reordered events.

Claim a job with an atomic lease and increment its attempt token on every claim, including reclamation by the same worker. Renew and complete with predicates on job ID, running state, current token and unexpired lease; zero rows means ownership was lost. Use the same business key across attempts for an external call. Record bounded retries, terminal failures and reviewable unknown outcomes. See lock-skip-locked.md for claim SQL.

Verify duplicate and conflicting requests, crash after domain commit, crash after provider acceptance, duplicate/out-of-order delivery, lease expiry and stale completion. Reconcile domain, provider and outbox evidence independently.
