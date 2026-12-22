/**
 * Development dashboard process: the real server. Unless the mode is live, it also runs a simulated
 * model catalog and a simulated network that carries the runner's connections.
 */
import { createServer } from 'node:http';
import { connect, createServer as createRelay, type Socket } from 'node:net';
import { readControl, simulatedModels } from './simulator.ts';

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

  const connected = () => readControl(process.env.VIBE_DEV_CONTROL).link === 'up';
  const sockets = new Set<Socket>();
  const relay = createRelay((incoming) => {
    if (!connected()) return incoming.destroy();
    const outgoing = connect(Number(process.env.VIBE_WORKER_PORT), '127.0.0.1');
    for (const [socket, peer] of [
      [incoming, outgoing],
      [outgoing, incoming],
    ] as const) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => {
        sockets.delete(socket);
        peer.destroy();
      });
      socket.pipe(peer);
    }
  });
  await new Promise<void>((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(Number(process.env.VIBE_DEV_LINK_PORT), '127.0.0.1', resolve);
  });
  relay.unref();
  // An outage also breaks connections that are already open.
  setInterval(() => {
    if (sockets.size && !connected()) for (const socket of sockets) socket.destroy();
  }, 100).unref();
}
await import('../serve.ts');
