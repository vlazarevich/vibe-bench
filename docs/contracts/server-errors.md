# Operating the server

`apps/server/src/http-errors.ts` maps errors to responses on the dashboard and worker listeners. `diagnostics.ts` writes the log.

- **OPS-1** An unexpected failure returns status 500 with `{"error":"Request failed"}` and an `X-Request-Id` header. The ID is a random UUID made by the server; an ID sent by the client is ignored. No other response carries the header.
- **OPS-2** Each unexpected failure writes one JSON line to standard error with that request ID, the time, method, route pattern, error class, symbolic error code where there is one, and code locations. It omits the error message, URL, query, headers, cookies, body, client address, and installation path, because these can contain credentials, preview tokens, or user content.
- **OPS-3** Only invalid client input returns 400 with validation issues. Stored or generated data that fails its schema is an unexpected failure.
- **OPS-4** Expected client errors, such as invalid input, missing authority, conflicts, and unknown records, are not logged.
- **OPS-5** On Vercel, a request that fails before the application is ready returns 503 with `{"error":"Dashboard unavailable"}`, an `X-Request-Id` header, and the same kind of log line with the route `vercel-handler`.

An example line, wrapped here for reading:

```json
{"time":"2026-01-01T00:00:00.000Z","level":"error","event":"request_failed",
 "requestId":"5e0c…","method":"GET","route":"/api/suites/:id",
 "error":{"type":"DatabaseError","code":"42P01","frames":["readSuite apps/server/src/features/suites.ts:60:18"]}}
```

A PostgreSQL error code is a [SQLSTATE](https://www.postgresql.org/docs/18/errcodes-appendix.html). To investigate a report, copy `X-Request-Id` from the failed response in the browser's network panel and search the dashboard's log for it.

A model catalog refresh failure is not a request failure. The [catalog contract](results.md#model-catalog) describes its response.

## Version

- **OPS-6** `GET /api/version` returns `{"version":"0.1.0","commit":"<full commit>"}` for the running dashboard. It needs no login, but answers only under the dashboard's own address. `version` comes from `package.json`. `commit` ends in `-modified` for a build with uncommitted changes, and is `null` when the build did not know it. Builds take it from `VIBE_COMMIT`, then from Vercel's build settings, then from Git. The dashboard also prints both when it starts, except on Vercel.

## Upgrades and restores

- **OPS-7** Starting a newer dashboard on an older database applies the missing migrations and keeps every suite, run, attempt, file, and judgment as it was stored. Submitted gradings give the same results as before.
- **OPS-8** All missing migrations are applied in one transaction. If one fails, the dashboard does not start, and the database stays as the older version left it. Nothing is rolled back to an older version automatically, and an older dashboard is not supported on a migrated database.
- **OPS-9** A `pg_dump` of the database, or a copy of the state directory of a stopped embedded installation, contains everything the dashboard stores. Restoring it returns to that point.
