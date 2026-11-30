'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// Tiny .env reader so no package is needed. Real environment variables win over the file.
function loadEnv(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = value;
  }
}

function getConfig(overrides = {}) {
  loadEnv(path.join(ROOT, '.env'));
  const e = process.env;
  return {
    port: Number(e.PORT || 3000),
    host: e.HOST || '0.0.0.0',
    dbPath: e.DB_PATH ? path.resolve(ROOT, e.DB_PATH) : path.join(ROOT, 'data', 'smartshop.db'),
    frontendDir: e.FRONTEND_DIR ? path.resolve(ROOT, e.FRONTEND_DIR) : path.join(ROOT, '..', 'frontend'),
    corsOrigin: e.CORS_ORIGIN || '*',
    sessionDays: Number(e.SESSION_DAYS || 30),
    resetCodeInResponse: (e.RESET_CODE_IN_RESPONSE ?? 'true') === 'true',
    ...overrides,
  };
}

module.exports = { getConfig };
