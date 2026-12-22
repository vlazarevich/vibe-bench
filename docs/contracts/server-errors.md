# Server errors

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
