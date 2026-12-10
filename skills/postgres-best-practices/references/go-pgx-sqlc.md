# Go transactions with pgxpool and sqlc

The caller that begins a transaction owns its finalization. Generate sqlc against pgx/v5 and bind all queries in the unit of work with `queries.WithTx(tx)`. Calling the original pool-backed queries can silently use another session. Set authenticated context and execute every protected query on the same transaction.

<!-- recipe: pgx-transaction -->
```go
// db is the sqlc-generated package. apply must finish reading before returning.
func transact(ctx context.Context, pool *pgxpool.Pool, queries *db.Queries,
    apply func(context.Context, *db.Queries) error) (err error) {
    acquireCtx, cancel := context.WithTimeout(ctx, time.Second)
    tx, err := pool.BeginTx(acquireCtx, pgx.TxOptions{})
    cancel()
    if err != nil {
        return err
    }
    defer func() {
        cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
        defer stop()
        if e := tx.Rollback(cleanup); e != nil && !errors.Is(e, pgx.ErrTxClosed) {
            err = errors.Join(err, e)
        }
    }()
    if err = apply(ctx, queries.WithTx(tx)); err != nil {
        return err
    }
    return tx.Commit(ctx)
}
```

This Go 1.21+ template uses context, errors, time, pgx/v5 and pgxpool. The acquisition deadline bounds acquisition and BEGIN. Give the whole request its own deadline. Cancelling BeginTx's context after BEGIN does not roll back the transaction. Close pgx.Rows on every path and check rows.Err() after iteration. Consume and close BatchResults and propagate Close errors before COMMIT. Keep network/provider calls outside the transaction.

Retry the whole transaction with bounded backoff on definite retryable aborts (40001, 40P01). A connection failure during COMMIT can leave the outcome unknown. Look up the durable business key through a fresh connection to the authoritative writer and follow external-effects.md. Monitor acquisition wait, canceled acquisitions, acquired/idle/total connections, transaction duration and saturation per target. Test canceled requests, connection reuse, effective login settings and rollback of a failed unit through the deployed pool mode.

[pgxpool](https://pkg.go.dev/github.com/jackc/pgx/v5/pgxpool) · [sqlc transactions](https://docs.sqlc.dev/en/stable/howto/transactions.html)
