import assert from 'node:assert/strict';
import test from 'node:test';
import { installPortalMiddleware } from '../packages/cli/src/portal/server.js';

test('the native portal returns a plain 404 without a deck and forwards deck links to Vite', () => {
  const middleware = [];
  const server = { middlewares: { use: (...args) => middleware.push(args) } };
  installPortalMiddleware({ server });
  const [handleRoot] = middleware.at(-1);

  function request(url, method = 'GET', headers = {}) {
    const result = {};
    handleRoot({ url, method, headers }, {
      writeHead(status, responseHeaders) {
        result.status = status;
        result.headers = responseHeaders;
      },
      end(body) { result.body = body; },
    }, () => { result.next = true; });
    return result;
  }

  for (const path of ['/', '/index.html', '/?deck=', '/?deck=%20', '/?present=1']) {
    const result = request(path);
    assert.equal(result.status, 404, path);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    assert.match(result.body, /Open a deck with \/\?deck=/);
  }
  assert.match(request('/', 'GET', { cookie: 'praxis_locale=zh' }).body, /打开文稿/);
  const head = request('/', 'HEAD');
  assert.equal(head.status, 404);
  assert.equal(head.body, undefined);
  for (const path of ['/?deck=demo', '/?deck=demo&present=1', '/index.html?deck=demo', '/workbench', '/lattice/portal/decks']) {
    assert.deepEqual(request(path), { next: true });
  }
});
