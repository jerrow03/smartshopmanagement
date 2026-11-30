'use strict';
const { HttpError } = require('./errors');

const bad = (message, code) => new HttpError(400, message, code || 'VALIDATION');

function str(value, field, { min = 1, max = 200, optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return '';
    throw bad(`${field} is required.`);
  }
  if (typeof value !== 'string') throw bad(`${field} must be text.`);
  const s = value.trim();
  if (!s && !optional) throw bad(`${field} is required.`);
  if (s.length < min && !optional) throw bad(`${field} must be at least ${min} characters.`);
  if (s.length > max) throw bad(`${field} must be ${max} characters or fewer.`);
  return s;
}

function int(value, field, { min = 0, max = 1e12 } = {}) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) throw bad(`${field} must be a whole number.`);
  if (n < min) throw bad(`${field} cannot be less than ${min.toLocaleString('en-UG')}.`);
  if (n > max) throw bad(`${field} is too large.`);
  return n;
}

function email(value) {
  const e = str(value, 'Email', { max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw bad('Enter a valid email address.');
  return e;
}

function password(value, field = 'Password') {
  if (typeof value !== 'string' || value.length === 0) throw bad(`${field} is required.`);
  if (value.length < 6) throw bad(`${field} must be at least 6 characters.`);
  if (value.length > 200) throw bad(`${field} must be 200 characters or fewer.`);
  return value;
}

function oneOf(value, field, list) {
  if (!list.includes(value)) throw bad(`${field} must be one of: ${list.join(', ')}.`);
  return value;
}

// Accepts epoch milliseconds or a date string. Missing value means "now".
function time(value, field = 'Date') {
  if (value === undefined || value === null || value === '') return Date.now();
  const t = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(t)) throw bad(`${field} is not a valid date.`);
  return Math.round(t);
}

function id(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'Record not found.', 'NOT_FOUND');
  return n;
}

module.exports = { str, int, email, password, oneOf, time, id };
