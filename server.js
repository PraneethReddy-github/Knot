import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachSignaling } from './worker/signaling-server.js';

const DIST = fileURLToPath(new URL('./dist', import.meta.url));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function unavailable(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(message);
}

export function createKnotServer({ dist = DIST, signalingOptions } = {}) {
  const root = resolve(dist);
  const server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      unavailable(res, 405, 'Method not allowed');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      unavailable(res, 400, 'Invalid path');
      return;
    }

    if (pathname === '/api/status') {
      res.writeHead(200, {
        'Content-Type': MIME_TYPES['.json'],
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ service: 'knot', ...signaling.status() }));
      return;
    }

    const file = resolve(root, pathname === '/' ? 'index.html' : `.${pathname}`);
    let stat;
    if (!file.includes('\0') && file.startsWith(root + sep)) {
      try { stat = statSync(file, { throwIfNoEntry: false }); } catch {}
    }
    if (!stat || !stat.isFile()) {
      unavailable(res, 404, 'Not found');
      return;
    }

    const ext = extname(file);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });

  const signaling = attachSignaling(server, signalingOptions);
  return { server, signaling };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  const { server } = createKnotServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`Knot running on http://localhost:${port}`);
  });
}
