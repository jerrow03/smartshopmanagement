'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { getConfig } = require('./config');
const { openDb } = require('./db');
const { HttpError } = require('./errors');
const { makeLimiter } = require('./auth');
const { buildRoutes } = require('./routes');

const MAX_BODY = 1024 * 1024; // 1 MB is far more than any SmartShop request needs
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
};

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; } else if (!tooBig) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) return reject(new HttpError(413, 'That request is too large.', 'TOO_LARGE'));
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new HttpError(400, 'The request body is not valid JSON.', 'BAD_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function createApp(overrides = {}) {
  const config = getConfig(overrides);
  const db = openDb(config.dbPath);
  const limiter = makeLimiter();
  const { routes, authenticate, shopFor } = buildRoutes({ db, config, limiter });

  const purge = () => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  purge();
  const purgeTimer = setInterval(purge, 60 * 60 * 1000);
  purgeTimer.unref();

  function setCommonHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
  }

  async function handleApi(req, res, url) {
    let methodMismatch = false;
    for (const r of routes) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      if (r.method !== req.method) { methodMismatch = true; continue; }

      const params = {};
      try { r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); }
      catch { throw new HttpError(400, 'The address contains invalid characters.', 'BAD_URL'); }

      const ctx = {
        req, params, status: 200, body: {},
        query: Object.fromEntries(url.searchParams),
        ip: req.socket.remoteAddress || 'unknown',
      };
      if (r.auth) {
        const a = authenticate(req);
        ctx.user = a.user;
        ctx.tokenHash = a.tokenHash;
        if (r.shop) {
          ctx.shop = shopFor(a.user.id);
          if (!ctx.shop) throw new HttpError(409, 'Create your shop first.', 'NO_SHOP');
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') ctx.body = await readBody(req);
      const out = await r.handler(ctx);
      return send(res, ctx.status, out === undefined ? { ok: true } : out);
    }
    if (methodMismatch) throw new HttpError(405, 'That method is not allowed for this address.', 'METHOD');
    throw new HttpError(404, 'Unknown API address.', 'NOT_FOUND');
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.', 'METHOD');
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'Bad address.', 'BAD_URL'); }
    const root = path.resolve(config.frontendDir);
    let file = path.resolve(root, '.' + path.normalize('/' + rel));
    if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(403, 'Forbidden.', 'FORBIDDEN');
    try { if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html'); } catch { /* handled below */ }
    if (!fs.existsSync(file)) {
      if (rel === '/' ) {
        return send(res, 200, { app: 'smartshop', message: 'The API is running, but the website files were not found at ' + root });
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const data = fs.readFileSync(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  const server = http.createServer(async (req, res) => {
    setCommonHeaders(res);
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      return serveStatic(req, res, url.pathname);
    } catch (err) {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError) return send(res, err.status, { error: err.message, code: err.code });
      console.error('[server error]', req.method, req.url, err);
      return send(res, 500, {
        error: 'The server hit an unexpected problem. Check the backend terminal for details, then try again.',
        code: 'SERVER_ERROR',
      });
    }
  });

  return {
    server, db, config,
    close() {
      clearInterval(purgeTimer);
      limiter.stop();
      server.closeAllConnections?.();
      server.close();
      try { db.close(); } catch { /* already closed */ }
    },
  };
}

module.exports = { createApp };
