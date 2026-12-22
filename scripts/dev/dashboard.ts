/** Development dashboard process: the real server, with a simulated model catalog unless the mode is live. */
import { createServer } from 'node:http';
import { simulatedModels } from './simulated-models.ts';

if (process.env.VIBE_DEV_MODE !== 'live') {
  const catalog = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        tier: 'pro',
        pagination: { page: 1, total_pages: 1, has_more: false },
        data: simulatedModels.map((model) => ({
          id: model.id,
          name: model.name,
          slug: model.id.replace(/^.*\//, ''),
          model_creator: { name: model.creator },
          parameters: { total: model.parameters },
          context_window_tokens: 200_000,
          licensing: { is_open_weights: model.open },
          openrouter_api_id: null,
          modalities: { input: { text: true, image: true }, output: { text: true } },
        })),
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    catalog.once('error', reject);
    catalog.listen(0, '127.0.0.1', resolve);
  });
  catalog.unref();
  const address = catalog.address();
  if (address === null || typeof address === 'string') throw new Error('Simulated catalog has no port');
  process.env.VIBE_MODEL_CATALOG_URL = `http://127.0.0.1:${address.port}/models`;
  process.env.ARTIFICIAL_ANALYSIS_API_KEY = 'simulated';
}
await import('../serve.ts');
