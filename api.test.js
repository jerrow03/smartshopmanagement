'use strict';
// Run with: npm test
// Starts the real server on a random port with an in-memory database and calls it over HTTP.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createApp } = require('../src/app');

let app; let base;
before(async () => {
  app = createApp({ dbPath: ':memory:', resetCodeInResponse: true, frontendDir: path.join(__dirname, '..', '..', 'frontend') });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + app.server.address().port;
});
after(() => app.close());

async function call(method, url, body, token) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, body: json };
}

const A = { name: 'Jerome', email: 'jerome@example.com', password: 'secret1' };
const B = { name: 'Betty', email: 'betty@example.com', password: 'secret2' };
let tokenA; let tokenB; let oilId; let soapId;

test('health check works without logging in', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.app, 'smartshop');
});

test('CORS preflight is allowed so the website can call from any address', async () => {
  const res = await fetch(base + '/api/auth/login', { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-headers'), /Authorization/);
});

test('the website itself is served', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<div id="app">/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/../backend/server.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e/backend/server.js')).status, 404);
});

test('SIGN UP: creates the account and logs the user in', async () => {
  const r = await call('POST', '/api/auth/register', A);
  assert.equal(r.status, 201);
  assert.ok(r.body.token);
  assert.equal(r.body.user.email, A.email);
  assert.equal(r.body.shop, null);
  assert.equal(r.body.user.password_hash, undefined);
  assert.equal(JSON.stringify(r.body).includes('scrypt'), false);
  tokenA = r.body.token;
});

test('SIGN UP: duplicate email (any letter case) is refused clearly', async () => {
  const r = await call('POST', '/api/auth/register', { ...A, email: 'JEROME@Example.com' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /already registered/);
});

test('SIGN UP: bad input gives a clear message', async () => {
  assert.match((await call('POST', '/api/auth/register', { ...B, password: '123' })).body.error, /at least 6/);
  assert.match((await call('POST', '/api/auth/register', { ...B, email: 'nope' })).body.error, /valid email/);
  assert.match((await call('POST', '/api/auth/register', { ...B, name: '' })).body.error, /Name is required/);
  assert.equal((await call('POST', '/api/auth/register', {})).status, 400);
});

test('LOGIN: works, ignoring email capitalisation and spaces', async () => {
  const r = await call('POST', '/api/auth/login', { email: '  Jerome@EXAMPLE.com ', password: A.password });
  assert.equal(r.status, 200);
  assert.ok(r.body.token);
  assert.equal(r.body.user.name, 'Jerome');
});

test('LOGIN: wrong password and unknown email give the same clear error', async () => {
  const bad = await call('POST', '/api/auth/login', { email: A.email, password: 'wrongpass' });
  const none = await call('POST', '/api/auth/login', { email: 'ghost@example.com', password: 'wrongpass' });
  assert.equal(bad.status, 401);
  assert.equal(none.status, 401);
  assert.equal(bad.body.error, none.body.error);
  assert.match(bad.body.error, /incorrect/);
});

test('invalid JSON body is a 400, not a crash', async () => {
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /not valid JSON/);
});

test('protected routes need a valid token', async () => {
  assert.equal((await call('GET', '/api/products')).status, 401);
  assert.equal((await call('GET', '/api/products', undefined, 'garbage')).status, 401);
  assert.equal((await call('GET', '/api/auth/me', undefined, tokenA)).status, 200);
});

test('shop is required before business data', async () => {
  const r = await call('GET', '/api/products', undefined, tokenA);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'NO_SHOP');
});

test('SHOP: create, read, update', async () => {
  const bad = await call('POST', '/api/shop', { name: 'Mart', type: 'Spaceship' }, tokenA);
  assert.equal(bad.status, 400);
  const r = await call('POST', '/api/shop', { name: 'Jerome Mini Mart', type: 'Kiosk' }, tokenA);
  assert.equal(r.status, 201);
  assert.equal((await call('POST', '/api/shop', { name: 'Again', type: 'Kiosk' }, tokenA)).status, 409);
  const u = await call('PUT', '/api/shop', { name: 'Big Mart', type: 'Wholesale', phone: '0700123456', address: 'Arua' }, tokenA);
  assert.equal(u.body.shop.name, 'Big Mart');
  assert.equal(u.body.shop.phone, '0700123456');
  const me = await call('GET', '/api/auth/me', undefined, tokenA);
  assert.equal(me.body.shop.type, 'Wholesale');
});

test('PRODUCTS: create with category, reject duplicates and negatives', async () => {
  const r = await call('POST', '/api/products', { name: 'Cooking oil', category: 'Groceries', sellingPrice: 10000, buyingCost: 8000, quantity: 20 }, tokenA);
  assert.equal(r.status, 201);
  assert.equal(r.body.product.category, 'Groceries');
  assert.equal(r.body.product.quantity, 20);
  assert.equal(r.body.product.openingStock, 20);
  oilId = r.body.product.id;
  const s = await call('POST', '/api/products', { name: 'Soap', sellingPrice: 2000, buyingCost: 1500, quantity: 10 }, tokenA);
  assert.equal(s.body.product.category, 'General');
  soapId = s.body.product.id;
  assert.equal((await call('POST', '/api/products', { name: 'cooking OIL', sellingPrice: 1, buyingCost: 1, quantity: 1 }, tokenA)).status, 409);
  assert.equal((await call('POST', '/api/products', { name: 'X', sellingPrice: -5, buyingCost: 1, quantity: 1 }, tokenA)).status, 400);
  assert.equal((await call('POST', '/api/products', { name: 'Y', sellingPrice: 1.5, buyingCost: 1, quantity: 1 }, tokenA)).status, 400);
  const list = await call('GET', '/api/products', undefined, tokenA);
  assert.equal(list.body.products.length, 2);
});

test('PRODUCTS: edit and stock correction', async () => {
  const r = await call('PUT', `/api/products/${soapId}`, { sellingPrice: 2500, quantity: 12 }, tokenA);
  assert.equal(r.body.product.sellingPrice, 2500);
  assert.equal(r.body.product.quantity, 12);
  assert.equal(r.body.product.name, 'Soap');
});

test('SALE: the cooking-oil example from the user journey', async () => {
  const r = await call('POST', '/api/sales', { items: [{ productId: oilId, quantity: 3 }], paymentMethod: 'Cash' }, tokenA);
  assert.equal(r.status, 201);
  assert.equal(r.body.sale.total, 30000);
  assert.equal(r.body.sale.costTotal, 24000);
  assert.equal(r.body.sale.profit, 6000);
  const p = await call('GET', `/api/products/${oilId}`, undefined, tokenA);
  assert.equal(p.body.product.quantity, 17);
});

test('SALE: selling more than is in stock is refused and nothing changes', async () => {
  const r = await call('POST', '/api/sales', { items: [{ productId: oilId, quantity: 25 }] }, tokenA);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'INSUFFICIENT_STOCK');
  assert.match(r.body.error, /Only 17 Cooking oil in stock/);
  assert.equal((await call('GET', `/api/products/${oilId}`, undefined, tokenA)).body.product.quantity, 17);
});

test('SALE: one bad line cancels the whole sale (all or nothing)', async () => {
  const r = await call('POST', '/api/sales', { items: [{ productId: soapId, quantity: 2 }, { productId: oilId, quantity: 99 }] }, tokenA);
  assert.equal(r.status, 409);
  assert.equal((await call('GET', `/api/products/${soapId}`, undefined, tokenA)).body.product.quantity, 12);
  assert.equal((await call('GET', '/api/sales', undefined, tokenA)).body.count, 1);
});

test('SALE: the price comes from the server, not the browser', async () => {
  const r = await call('POST', '/api/sales', { items: [{ productId: soapId, quantity: 2, unitPrice: 1 }], paymentMethod: 'Mobile money' }, tokenA);
  assert.equal(r.body.sale.total, 5000);
  assert.equal((await call('POST', '/api/sales', { items: [] }, tokenA)).status, 400);
  assert.equal((await call('POST', '/api/sales', { items: [{ productId: soapId, quantity: 0 }] }, tokenA)).status, 400);
  assert.equal((await call('POST', '/api/sales', { items: [{ productId: soapId, quantity: 1 }], paymentMethod: 'Bitcoin' }, tokenA)).status, 400);
});

test('RESTOCK: adds stock and records a purchase', async () => {
  const r = await call('POST', `/api/products/${oilId}/restock`, { quantity: 10, unitCost: 8500 }, tokenA);
  assert.equal(r.status, 201);
  assert.equal(r.body.product.quantity, 27);
  assert.equal(r.body.product.buyingCost, 8500);
  assert.equal(r.body.purchase.totalCost, 85000);
  const list = await call('GET', '/api/purchases', undefined, tokenA);
  assert.equal(list.body.purchases.length, 1);
  assert.equal((await call('POST', `/api/products/${oilId}/restock`, { quantity: 0 }, tokenA)).status, 400);
});

test('EXPENSES: create, edit, list, delete', async () => {
  const r = await call('POST', '/api/expenses', { description: 'Transport', amount: 5000 }, tokenA);
  assert.equal(r.status, 201);
  const id = r.body.expense.id;
  assert.equal((await call('POST', '/api/expenses', { description: 'Bad', amount: 0 }, tokenA)).status, 400);
  assert.equal((await call('PUT', `/api/expenses/${id}`, { amount: 6000 }, tokenA)).body.expense.amount, 6000);
  assert.equal((await call('GET', '/api/expenses', undefined, tokenA)).body.expenses.length, 1);
  assert.equal((await call('DELETE', `/api/expenses/${id}`, undefined, tokenA)).status, 200);
  assert.equal((await call('GET', '/api/expenses', undefined, tokenA)).body.expenses.length, 0);
  await call('POST', '/api/expenses', { description: 'Rent', amount: 20000 }, tokenA);
});

test('DASHBOARD: totals match the recorded data', async () => {
  const r = (await call('GET', '/api/dashboard?tz=-180', undefined, tokenA)).body;
  // sales: 30,000 (oil) + 5,000 (2 soap); cost: 24,000 + 3,000
  assert.equal(r.revenue, 35000);
  assert.equal(r.cogs, 27000);
  assert.equal(r.grossProfit, 8000);
  assert.equal(r.expenses, 20000);
  assert.equal(r.netProfit, -12000);
  assert.equal(r.salesCount, 2);
  assert.equal(r.stockValue, 27 * 8500 + 10 * 1500);
  assert.equal(r.last7.length, 7);
  assert.equal(r.last7[6].total, 35000);
  assert.equal(r.topProducts[0].name, 'Cooking oil');
  assert.equal(r.onboarding.hasSale, true);
  assert.equal(r.onboarding.advisorOpened, false);
});

test('ADVISOR: asks for more data first, then gives advice from real numbers', async () => {
  const first = await call('GET', '/api/advisor', undefined, tokenA);
  assert.match(first.body.tips[0].title, /Not enough data/);
  await call('POST', '/api/sales', { items: [{ productId: oilId, quantity: 1 }] }, tokenA);
  const r = await call('GET', '/api/advisor', undefined, tokenA);
  assert.match(r.body.tips[0].title, /best seller is Cooking oil/);
  assert.ok(r.body.tips.some((t) => /Expenses are higher/.test(t.title)));
  assert.equal((await call('GET', '/api/dashboard', undefined, tokenA)).body.onboarding.advisorOpened, true);
});

test('DEMO: loads the cooking-oil example once', async () => {
  const r = await call('POST', '/api/auth/register', B);
  tokenB = r.body.token;
  await call('POST', '/api/shop', { name: 'Betty Shop', type: 'Retail shop' }, tokenB);
  const d = await call('POST', '/api/demo/cooking-oil', undefined, tokenB);
  assert.equal(d.status, 201);
  assert.equal(d.body.product.quantity, 17);
  assert.equal(d.body.sale.profit, 6000);
  assert.equal((await call('POST', '/api/demo/cooking-oil', undefined, tokenB)).status, 409);
});

test('DATA ISOLATION: shop B can never read or change shop A', async () => {
  const bProducts = (await call('GET', '/api/products', undefined, tokenB)).body.products;
  assert.equal(bProducts.length, 1);
  assert.equal(bProducts[0].name, 'Cooking oil');
  assert.notEqual(bProducts[0].id, oilId);

  assert.equal((await call('GET', `/api/products/${oilId}`, undefined, tokenB)).status, 404);
  assert.equal((await call('PUT', `/api/products/${oilId}`, { sellingPrice: 1 }, tokenB)).status, 404);
  assert.equal((await call('DELETE', `/api/products/${oilId}`, undefined, tokenB)).status, 404);
  assert.equal((await call('POST', `/api/products/${oilId}/restock`, { quantity: 5 }, tokenB)).status, 404);
  assert.equal((await call('POST', '/api/sales', { items: [{ productId: oilId, quantity: 1 }] }, tokenB)).status, 404);

  const aSale = (await call('GET', '/api/sales', undefined, tokenA)).body.sales[0];
  assert.equal((await call('GET', `/api/sales/${aSale.id}`, undefined, tokenB)).status, 404);
  const bSales = (await call('GET', '/api/sales', undefined, tokenB)).body;
  assert.equal(bSales.count, 1);

  const aExp = (await call('GET', '/api/expenses', undefined, tokenA)).body.expenses[0];
  assert.equal((await call('PUT', `/api/expenses/${aExp.id}`, { amount: 1 }, tokenB)).status, 404);
  assert.equal((await call('DELETE', `/api/expenses/${aExp.id}`, undefined, tokenB)).status, 404);
  assert.equal((await call('GET', '/api/expenses', undefined, tokenB)).body.expenses.length, 0);

  const aCat = (await call('GET', '/api/categories', undefined, tokenA)).body.categories[0];
  assert.equal((await call('DELETE', `/api/categories/${aCat.id}`, undefined, tokenB)).status, 404);
  assert.equal((await call('POST', '/api/products', { name: 'Hack', sellingPrice: 1, buyingCost: 1, quantity: 1, categoryId: aCat.id }, tokenB)).status, 400);

  const aDash = (await call('GET', '/api/dashboard', undefined, tokenA)).body;
  assert.equal(aDash.salesCount, 3);
  const bDash = (await call('GET', '/api/dashboard', undefined, tokenB)).body;
  assert.equal(bDash.revenue, 30000);
  assert.equal(bDash.expenses, 0);

  // A's data is untouched
  assert.equal((await call('GET', `/api/products/${oilId}`, undefined, tokenA)).body.product.sellingPrice, 10000);
});

test('DELETE PRODUCT: past sales stay in the history', async () => {
  assert.equal((await call('DELETE', `/api/products/${soapId}`, undefined, tokenA)).status, 200);
  const sales = (await call('GET', '/api/sales', undefined, tokenA)).body.sales;
  const soapSale = sales.find((s) => s.items.some((i) => i.name === 'Soap'));
  assert.ok(soapSale);
  assert.equal(soapSale.total, 5000);
  assert.equal(soapSale.items[0].productId, null);
});

test('ACCOUNT: change name; email change needs the current password and must be unique', async () => {
  assert.equal((await call('PUT', '/api/account', { name: 'Jerome K', email: A.email }, tokenA)).body.user.name, 'Jerome K');
  assert.equal((await call('PUT', '/api/account', { name: 'Jerome K', email: 'new@example.com' }, tokenA)).status, 400);
  assert.equal((await call('PUT', '/api/account', { name: 'Jerome K', email: B.email, currentPassword: A.password }, tokenA)).status, 409);
  const ok = await call('PUT', '/api/account', { name: 'Jerome K', email: 'New@Example.com', currentPassword: A.password }, tokenA);
  assert.equal(ok.body.user.email, 'new@example.com');
  A.email = 'new@example.com';
  assert.equal((await call('POST', '/api/auth/login', { email: A.email, password: A.password })).status, 200);
});

test('PASSWORD: change needs the current password, then old one stops working', async () => {
  const second = (await call('POST', '/api/auth/login', { email: A.email, password: A.password })).body.token;
  assert.equal((await call('PUT', '/api/account/password', { currentPassword: 'nope', newPassword: 'newpass1' }, tokenA)).status, 400);
  assert.equal((await call('PUT', '/api/account/password', { currentPassword: A.password, newPassword: A.password }, tokenA)).status, 400);
  assert.equal((await call('PUT', '/api/account/password', { currentPassword: A.password, newPassword: '123' }, tokenA)).status, 400);
  assert.equal((await call('PUT', '/api/account/password', { currentPassword: A.password, newPassword: 'newpass1' }, tokenA)).status, 200);
  assert.equal((await call('POST', '/api/auth/login', { email: A.email, password: A.password })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { email: A.email, password: 'newpass1' })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', undefined, tokenA)).status, 200); // this device stays logged in
  assert.equal((await call('GET', '/api/auth/me', undefined, second)).status, 401); // other devices are logged out
  A.password = 'newpass1';
});

test('FORGOT PASSWORD: code, wrong code, reset, single use', async () => {
  const none = await call('POST', '/api/auth/forgot', { email: 'ghost@example.com' });
  assert.equal(none.status, 200);
  assert.equal(none.body.devCode, undefined);

  const f = await call('POST', '/api/auth/forgot', { email: A.email });
  assert.equal(f.status, 200);
  assert.match(f.body.devCode, /^\d{6}$/);

  assert.match((await call('POST', '/api/auth/reset', { email: A.email, code: '000000', password: 'brandnew1' })).body.error, /not correct/);
  assert.match((await call('POST', '/api/auth/reset', { email: A.email, code: f.body.devCode, password: '123' })).body.error, /at least 6/);
  const ok = await call('POST', '/api/auth/reset', { email: A.email, code: f.body.devCode, password: 'brandnew1' });
  assert.equal(ok.status, 200);
  assert.equal((await call('POST', '/api/auth/reset', { email: A.email, code: f.body.devCode, password: 'again123' })).status, 400);
  assert.equal((await call('POST', '/api/auth/login', { email: A.email, password: 'newpass1' })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { email: A.email, password: 'brandnew1' })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', undefined, tokenA)).status, 401); // reset logs out every device
});

test('FORGOT PASSWORD: five wrong codes cancel the code', async () => {
  const f = await call('POST', '/api/auth/forgot', { email: B.email });
  for (let i = 0; i < 5; i++) await call('POST', '/api/auth/reset', { email: B.email, code: '111111', password: 'whatever1' });
  const r = await call('POST', '/api/auth/reset', { email: B.email, code: f.body.devCode, password: 'whatever1' });
  assert.equal(r.status, 400);
  assert.equal((await call('POST', '/api/auth/login', { email: B.email, password: B.password })).status, 200);
});

test('LOGIN: repeated wrong passwords are slowed down, and a correct login still works for others', async () => {
  const email = 'locked@example.com';
  await call('POST', '/api/auth/register', { name: 'L', email, password: 'rightpass' });
  let last;
  for (let i = 0; i < 11; i++) last = await call('POST', '/api/auth/login', { email, password: 'wrong' + i });
  assert.equal(last.status, 429);
  assert.equal((await call('POST', '/api/auth/login', { email: A.email, password: 'brandnew1' })).status, 200);
});

test('LOGOUT: the token stops working', async () => {
  const t = (await call('POST', '/api/auth/login', { email: A.email, password: 'brandnew1' })).body.token;
  assert.equal((await call('POST', '/api/auth/logout', undefined, t)).status, 200);
  assert.equal((await call('GET', '/api/auth/me', undefined, t)).status, 401);
});

test('unknown API addresses and wrong methods give clear JSON errors', async () => {
  assert.equal((await call('GET', '/api/nothing')).status, 404);
  assert.equal((await call('DELETE', '/api/health')).status, 405);
});
