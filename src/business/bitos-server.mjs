import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { json, loadBusinessService, readBody, sendError } from './server.mjs';
import { bitosCatalog, invokeBitOS, invokePath } from './bitos-tools.mjs';
import { createRenderer } from './render.mjs';
import { cleanupSourcePackages } from './source-package.mjs';

const defaultStaticRoot = fileURLToPath(new URL('../../dist-bitos/', import.meta.url));
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const editorPath = '/apps/lattice/';

export function createBitOSServer({ business, staticRoot = defaultStaticRoot }) {
  const server = createServer({ maxHeaderSize: 16384, requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/health') {
        await business.ready;
        return json(response, 200, { status: 'ok', app: 'lattice' });
      }
      if (request.method === 'GET' && request.url === '/api/bitos/tools') return json(response, 200, bitosCatalog);
      if (request.method === 'POST' && request.url === invokePath) {
        const raw = await readBody(request, 3 * 1024 * 1024);
        const value = await invokeBitOS(business, raw, request.headers['x-bitos-assertion']);
        return json(response, 200, value);
      }
      const path = request.url.split('?')[0];
      const asset = /^\/apps\/lattice\/assets\/([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+)$/.exec(path);
      const file = path === editorPath ? 'index.html' : asset && `assets/${asset[1]}`;
      const mimeType = file && mimeTypes[extname(file)];
      if (!['GET', 'HEAD'].includes(request.method) || !mimeType) return json(response, 404, { code: 'NOT_FOUND' });
      const content = await readFile(resolve(staticRoot, file));
      response.writeHead(200, {
        'Content-Type': mimeType, 'Content-Length': content.byteLength,
        'Cache-Control': asset ? 'public, max-age=31536000, immutable' : 'no-store',
        'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      if (error.code === 'ENOENT') return json(response, 404, { code: 'NOT_FOUND' });
      sendError(response, error);
    }
  });
  const cleanup = setInterval(() => {
    cleanupSourcePackages(business).catch(() => console.warn('Lattice source-package cleanup failed'));
    for (const store of business.stores.values()) {
      store.pruneStagedImages().catch(() => console.warn('Lattice staged image cleanup failed'));
    }
  }, 5 * 60_000);
  cleanup.unref();
  server.once('close', () => clearInterval(cleanup));
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = { '--host': '127.0.0.1', '--port': '4329' };
  for (let index = 0; index < args.length; index += 2) {
    if (!Object.hasOwn(options, args[index]) || !args[index + 1]) throw new Error('Unknown BitOS server argument.');
    options[args[index]] = args[index + 1];
  }
  const port = Number(options['--port']);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid BitOS server port.');
  const business = loadBusinessService(process.env, createRenderer());
  await business.ready;
  const server = createBitOSServer({ business });
  server.listen(port, options['--host'], () => {
    process.stdout.write(`Lattice BitOS runtime listening on http://${options['--host']}:${port}\n`);
  });
}
