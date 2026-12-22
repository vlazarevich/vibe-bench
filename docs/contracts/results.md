# Results and model catalog

`packages/contracts/src/results.ts` defines grade facts and aggregation. `features/results.ts` reads submitted gradings joined to immutable run snapshots. `features/model-catalog.ts` supplies model metadata.

## Results

- **RES-1** Only submitted gradings count. Ungraded and skipped cells are left out; a zero grade is included.
- **RES-2** The dashboard shows live runs only. The API returns live or fixture results, never both together.
- **RES-3** Dates filter by submission time in UTC. Other filters are family (creator), size class, license, harness, effort, suite, and task type.
- **RES-4** Results group by model, suite, or task. A score first averages the graded cells in each suite category, then averages those categories equally. Statistics and details use the same filtered cells.
- **RES-5** A score with fewer than 20 grades is shown as low confidence and cannot be highlighted as best.
- **RES-6** A trend divides the period into at most 12 equal parts and compares the first and last that have grades. With only one, no change is shown.
- **RES-7** A query returns at most 100,000 grades and says when it was cut off.
- **RES-8** Later suite edits do not change submitted scores.

## Model catalog

The catalog adds names, creators, licenses, sizes, context windows, and modalities to models. It never decides which models can run.

- **CAT-1** The server requests `VIBE_MODEL_CATALOG_URL`, which defaults to `https://artificialanalysis.ai/api/v2/language/models`. It adds `?page=<n>` and sends `ARTIFICIAL_ANALYSIS_API_KEY` as `x-api-key`. A 403 on the first page switches to the same URL with `/free` appended.
- **CAT-2** The endpoint must be an HTTP(S) URL without credentials, a query, or a fragment. A blank value uses the default. Any other value stops the dashboard from starting.
- **CAT-3** Without a key, no request is made. Runs, grading, and Results still work.
- **CAT-4** A valid catalog is stored in PostgreSQL for one day. Concurrent readers in one process share a refresh.
- **CAT-5** A failed or invalid refresh keeps the last catalog, reports it as unavailable with a generic reason, and is not retried for five minutes.
- **CAT-6** Models match by name, slug, or alias, ignoring case. A provider prefix is dropped only when the rest matches one model. Nothing is matched by similarity.
- **CAT-7** Undisclosed licenses, sizes, and modalities stay unknown. The Free tier omits most of them.
- **CAT-8** Size classes come from disclosed parameters in billions: XS below 4, S below 12, M below 40, L below 100, XL below 400, and XXL from 400. These are this product's categories, not Artificial Analysis's.
- **CAT-9** A stored catalog belongs to the endpoint it came from. After the endpoint changes, the old catalog is not served, and the next successful refresh replaces it. A catalog stored before endpoints were recorded has no known origin and is never served.

To simulate the catalog, point `VIBE_MODEL_CATALOG_URL` at a local server that returns the page format in `model-catalog.ts` and set any non-empty key. [Development environments](../development.md) do this by default. Never send a real key to an endpoint you do not trust.
