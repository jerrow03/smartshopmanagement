'use strict';
const crypto = require('crypto');

// Passwords are hashed with scrypt (built into Node) and a random salt per user.
const scrypt = (password, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key)))
  );

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const key = await scrypt(password, Buffer.from(salt, 'base64'));
  const expected = Buffer.from(hash, 'base64');
  return expected.length === key.length && crypto.timingSafeEqual(expected, key);
}

// Used when the email does not exist, so a login for an unknown email takes as long
// as one for a real email and does not reveal which accounts exist.
let dummy;
async function dummyVerify(password) {
  dummy = dummy || (await hashPassword('not-a-real-password'));
  await verifyPassword(password, dummy);
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');

// Counts attempts per key inside a time window (used to slow down password guessing).
function makeLimiter() {
  const map = new Map();
  const timer = setInterval(() => {
    const t = Date.now();
    for (const [k, e] of map) if (e.reset < t) map.delete(k);
  }, 10 * 60 * 1000);
  timer.unref();
  return {
    blocked(key, max) {
      const e = map.get(key);
      return !!e && e.reset > Date.now() && e.n >= max;
    },
    hit(key, windowMs) {
      const t = Date.now();
      let e = map.get(key);
      if (!e || e.reset < t) { e = { n: 0, reset: t + windowMs }; map.set(key, e); }
      e.n += 1;
      return e.n;
    },
    clear(key) { map.delete(key); },
    stop() { clearInterval(timer); },
  };
}

module.exports = { hashPassword, verifyPassword, dummyVerify, sha256, newToken, makeLimiter };
