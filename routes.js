'use strict';
const crypto = require('crypto');
const { HttpError } = require('./errors');
const v = require('./validate');
const { hashPassword, verifyPassword, dummyVerify, sha256, newToken } = require('./auth');
const { tx } = require('./db');
const { sendResetCode } = require('./mailer');
const { buildAdvice } = require('./advisor');

const SHOP_TYPES = ['Retail shop', 'Wholesale', 'Kiosk', 'Pharmacy', 'Hardware', 'Other'];
const PAYMENT_METHODS = ['Cash', 'Mobile money', 'Credit', 'Bank'];
const LOW_STOCK = 5;
const DAY = 864e5;
const now = () => Date.now();

// Each route: method, path pattern, handler(ctx), options.
// By default a route needs a logged-in user AND an existing shop.
//   { auth: false }  -> public
//   { shop: false }  -> needs login only
function buildRoutes({ db, config, limiter }) {
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    const auth = opts.auth !== false;
    routes.push({ method, re, keys, handler, auth, shop: auth && opts.shop !== false });
  };

  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);

  // ---------- output shapes ----------
  const userOut = (u) => ({ id: u.id, name: u.name, email: u.email, createdAt: u.created_at });
  const shopOut = (s) => s && ({
    id: s.id, name: s.name, type: s.type, phone: s.phone, address: s.address,
    currency: s.currency, createdAt: s.created_at,
  });
  const productOut = (p) => ({
    id: p.id, name: p.name, categoryId: p.category_id, category: p.category_name || 'General',
    sellingPrice: p.selling_price, buyingCost: p.buying_cost, quantity: p.quantity,
    openingStock: p.opening_stock, createdAt: p.created_at, updatedAt: p.updated_at,
  });
  const PRODUCT_SELECT = `SELECT p.*, c.name AS category_name FROM products p
                          LEFT JOIN categories c ON c.id = p.category_id`;

  // ---------- sessions ----------
  function createSession(userId) {
    const token = newToken();
    const t = now();
    run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)',
      sha256(token), userId, t, t + config.sessionDays * DAY);
    return token;
  }

  function authenticate(req) {
    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!m) throw new HttpError(401, 'Please log in to continue.', 'UNAUTHENTICATED');
    const tokenHash = sha256(m[1].trim());
    const user = get(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`, tokenHash, now());
    if (!user) throw new HttpError(401, 'Your session has expired. Log in again.', 'UNAUTHENTICATED');
    return { user, tokenHash };
  }

  const shopFor = (userId) => get('SELECT * FROM shops WHERE owner_user_id = ?', userId);

  // ---------- helpers that touch several tables ----------
  function resolveCategory(shopId, body) {
    if (body.categoryId !== undefined && body.categoryId !== null && body.categoryId !== '') {
      const cid = v.int(body.categoryId, 'Category', { min: 1 });
      if (!get('SELECT 1 FROM categories WHERE id = ? AND shop_id = ?', cid, shopId)) {
        throw new HttpError(400, 'That category does not exist in your shop.', 'VALIDATION');
      }
      return cid;
    }
    const name = v.str(body.category, 'Category', { max: 60, optional: true }) || 'General';
    const found = get('SELECT id FROM categories WHERE shop_id = ? AND name = ?', shopId, name);
    if (found) return found.id;
    return Number(run('INSERT INTO categories (shop_id, name) VALUES (?,?)', shopId, name).lastInsertRowid);
  }

  function loadProduct(shopId, id) {
    const p = get(`${PRODUCT_SELECT} WHERE p.id = ? AND p.shop_id = ?`, id, shopId);
    if (!p) throw new HttpError(404, 'Product not found.', 'NOT_FOUND');
    return p;
  }

  function saleOut(sale, items) {
    return {
      id: sale.id, soldAt: sale.sold_at, total: sale.total, costTotal: sale.cost_total,
      profit: sale.total - sale.cost_total, paymentMethod: sale.payment_method,
      paymentStatus: sale.payment_status, note: sale.note,
      items: items.map((i) => ({
        id: i.id, productId: i.product_id, name: i.product_name, quantity: i.quantity,
        unitPrice: i.unit_price, unitCost: i.unit_cost, lineTotal: i.line_total,
      })),
    };
  }

  function loadSales(shopId, { from, to, limit, offset }) {
    const sales = all(
      `SELECT * FROM sales WHERE shop_id = ? AND sold_at >= ? AND sold_at <= ?
        ORDER BY sold_at DESC, id DESC LIMIT ? OFFSET ?`, shopId, from, to, limit, offset);
    if (!sales.length) return [];
    const marks = sales.map(() => '?').join(',');
    const items = all(`SELECT * FROM sale_items WHERE sale_id IN (${marks}) ORDER BY id`, ...sales.map((s) => s.id));
    return sales.map((s) => saleOut(s, items.filter((i) => i.sale_id === s.id)));
  }

  // Record a sale. Prices come from the database, never from the browser.
  // Everything happens in one transaction, so a failed line leaves stock untouched.
  function recordSale(shopId, rawItems, paymentMethod, note) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) throw new HttpError(400, 'Add at least one product to the sale.', 'VALIDATION');
    if (rawItems.length > 100) throw new HttpError(400, 'A sale can have at most 100 lines.', 'VALIDATION');
    const wanted = new Map();
    for (const it of rawItems) {
      const pid = v.int(it && it.productId, 'Product', { min: 1 });
      const qty = v.int(it && it.quantity, 'Quantity', { min: 1, max: 1e6 });
      wanted.set(pid, (wanted.get(pid) || 0) + qty);
    }
    const saleId = tx(db, () => {
      let total = 0; let cost = 0;
      const lines = [];
      for (const [pid, qty] of wanted) {
        const p = get('SELECT * FROM products WHERE id = ? AND shop_id = ?', pid, shopId);
        if (!p) throw new HttpError(404, 'A product in this sale is not in your shop. Refresh and try again.', 'NOT_FOUND');
        if (p.quantity < qty) {
          throw new HttpError(409, `Only ${p.quantity} ${p.name} in stock. You tried to sell ${qty}.`, 'INSUFFICIENT_STOCK');
        }
        const res = run('UPDATE products SET quantity = quantity - ?, updated_at = ? WHERE id = ? AND shop_id = ? AND quantity >= ?',
          qty, now(), pid, shopId, qty);
        if (res.changes !== 1) throw new HttpError(409, `Stock for ${p.name} changed. Check the quantity and try again.`, 'INSUFFICIENT_STOCK');
        lines.push({ p, qty });
        total += qty * p.selling_price;
        cost += qty * p.buying_cost;
      }
      const sid = Number(run(
        `INSERT INTO sales (shop_id, total, cost_total, payment_method, payment_status, note, sold_at)
         VALUES (?,?,?,?,?,?,?)`,
        shopId, total, cost, paymentMethod, paymentMethod === 'Credit' ? 'unpaid' : 'paid', note, now()).lastInsertRowid);
      for (const { p, qty } of lines) {
        run(`INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, unit_cost, line_total)
             VALUES (?,?,?,?,?,?,?)`, sid, p.id, p.name, qty, p.selling_price, p.buying_cost, qty * p.selling_price);
      }
      return sid;
    });
    return saleByIdOrThrow(shopId, saleId);
  }

  function saleByIdOrThrow(shopId, id) {
    const sale = get('SELECT * FROM sales WHERE id = ? AND shop_id = ?', id, shopId);
    if (!sale) throw new HttpError(404, 'Sale not found.', 'NOT_FOUND');
    return saleOut(sale, all('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id', id));
  }

  // Record stock bought from a supplier and add it to the shelf.
  function recordPurchase(shopId, rawItems, supplier, when) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) throw new HttpError(400, 'Add at least one product to the purchase.', 'VALIDATION');
    if (rawItems.length > 100) throw new HttpError(400, 'A purchase can have at most 100 lines.', 'VALIDATION');
    const id = tx(db, () => {
      const lines = [];
      let total = 0;
      for (const it of rawItems) {
        const pid = v.int(it && it.productId, 'Product', { min: 1 });
        const qty = v.int(it && it.quantity, 'Quantity', { min: 1, max: 1e6 });
        const p = get('SELECT * FROM products WHERE id = ? AND shop_id = ?', pid, shopId);
        if (!p) throw new HttpError(404, 'A product in this purchase is not in your shop.', 'NOT_FOUND');
        const unitCost = it.unitCost === undefined || it.unitCost === null || it.unitCost === ''
          ? p.buying_cost : v.int(it.unitCost, 'Unit cost', { min: 0 });
        lines.push({ p, qty, unitCost });
        total += qty * unitCost;
      }
      const pid = Number(run('INSERT INTO purchases (shop_id, supplier_name, total_cost, purchased_at) VALUES (?,?,?,?)',
        shopId, supplier, total, when).lastInsertRowid);
      for (const { p, qty, unitCost } of lines) {
        run('INSERT INTO purchase_items (purchase_id, product_id, product_name, quantity, unit_cost, line_total) VALUES (?,?,?,?,?,?)',
          pid, p.id, p.name, qty, unitCost, qty * unitCost);
        // Quantity goes up and the latest buying cost becomes the product's cost.
        run('UPDATE products SET quantity = quantity + ?, buying_cost = ?, updated_at = ? WHERE id = ? AND shop_id = ?',
          qty, unitCost, now(), p.id, shopId);
      }
      return pid;
    });
    return purchaseById(shopId, id);
  }

  function purchaseById(shopId, id) {
    const p = get('SELECT * FROM purchases WHERE id = ? AND shop_id = ?', id, shopId);
    return purchaseOut(p, all('SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id', id));
  }
  const purchaseOut = (p, items) => ({
    id: p.id, supplier: p.supplier_name, totalCost: p.total_cost, purchasedAt: p.purchased_at,
    items: items.map((i) => ({ id: i.id, productId: i.product_id, name: i.product_name, quantity: i.quantity, unitCost: i.unit_cost, lineTotal: i.line_total })),
  });

  // ================= PUBLIC =================
  route('GET', '/api/health', () => ({ ok: true, app: 'smartshop', version: '1.0.0', time: now() }), { auth: false });

  // ================= AUTH =================
  route('POST', '/api/auth/register', async (c) => {
    const name = v.str(c.body.name, 'Name', { max: 100 });
    const email = v.email(c.body.email);
    const password = v.password(c.body.password);
    const taken = new HttpError(409, 'That email is already registered. Log in instead.', 'EMAIL_TAKEN');
    if (get('SELECT 1 FROM users WHERE email = ?', email)) throw taken;
    const hash = await hashPassword(password);
    let id;
    try {
      id = Number(run('INSERT INTO users (name, email, password_hash, created_at) VALUES (?,?,?,?)', name, email, hash, now()).lastInsertRowid);
    } catch (e) {
      if (/UNIQUE/i.test(String(e.message))) throw taken;
      throw e;
    }
    c.status = 201;
    return { token: createSession(id), user: userOut(get('SELECT * FROM users WHERE id = ?', id)), shop: null };
  }, { auth: false });

  route('POST', '/api/auth/login', async (c) => {
    const email = v.email(c.body.email);
    const password = typeof c.body.password === 'string' ? c.body.password : '';
    if (!password) throw new HttpError(400, 'Password is required.', 'VALIDATION');
    const key = `login:${c.ip}:${email}`;
    if (limiter.blocked(key, 10)) {
      throw new HttpError(429, 'Too many failed log-in attempts. Wait 15 minutes, or use Forgot password.', 'RATE_LIMITED');
    }
    const user = get('SELECT * FROM users WHERE email = ?', email);
    const good = user ? await verifyPassword(password, user.password_hash) : (await dummyVerify(password), false);
    if (!good) {
      limiter.hit(key, 15 * 60 * 1000);
      throw new HttpError(401, 'Email or password is incorrect.', 'BAD_CREDENTIALS');
    }
    limiter.clear(key);
    return { token: createSession(user.id), user: userOut(user), shop: shopOut(shopFor(user.id)) };
  }, { auth: false });

  route('POST', '/api/auth/logout', (c) => {
    run('DELETE FROM sessions WHERE token_hash = ?', c.tokenHash);
    return { ok: true };
  }, { shop: false });

  route('GET', '/api/auth/me', (c) => ({ user: userOut(c.user), shop: shopOut(shopFor(c.user.id)) }), { shop: false });

  route('POST', '/api/auth/forgot', async (c) => {
    const email = v.email(c.body.email);
    const message = 'If that email has an account, a reset code has been issued. It works for 10 minutes.';
    if (limiter.hit(`forgot:${email}`, 60 * 60 * 1000) > 5) {
      throw new HttpError(429, 'Too many reset requests. Try again in an hour.', 'RATE_LIMITED');
    }
    const user = get('SELECT * FROM users WHERE email = ?', email);
    if (!user) return { message };
    const code = String(crypto.randomInt(100000, 1000000));
    run('INSERT OR REPLACE INTO password_resets (user_id, code_hash, expires_at, attempts) VALUES (?,?,?,0)',
      user.id, sha256(code), now() + 10 * 60 * 1000);
    await sendResetCode(user.email, code);
    return config.resetCodeInResponse ? { message, devCode: code } : { message };
  }, { auth: false });

  route('POST', '/api/auth/reset', async (c) => {
    const email = v.email(c.body.email);
    const code = v.str(c.body.code, 'Reset code', { max: 20 });
    const password = v.password(c.body.password, 'New password');
    const user = get('SELECT * FROM users WHERE email = ?', email);
    const reset = user && get('SELECT * FROM password_resets WHERE user_id = ?', user.id);
    if (!reset) throw new HttpError(400, 'That code is not correct. Request a new one.', 'BAD_CODE');
    if (reset.expires_at < now()) {
      run('DELETE FROM password_resets WHERE user_id = ?', user.id);
      throw new HttpError(400, 'That code has expired. Request a new one.', 'CODE_EXPIRED');
    }
    const a = Buffer.from(sha256(code)); const b = Buffer.from(reset.code_hash);
    if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) {
      if (reset.attempts + 1 >= 5) {
        run('DELETE FROM password_resets WHERE user_id = ?', user.id);
        throw new HttpError(400, 'Too many wrong codes. Request a new one.', 'BAD_CODE');
      }
      run('UPDATE password_resets SET attempts = attempts + 1 WHERE user_id = ?', user.id);
      throw new HttpError(400, 'That code is not correct.', 'BAD_CODE');
    }
    run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(password), user.id);
    run('DELETE FROM password_resets WHERE user_id = ?', user.id);
    run('DELETE FROM sessions WHERE user_id = ?', user.id); // log out everywhere
    limiter.clear(`login:${c.ip}:${email}`);
    return { message: 'Password changed. Log in with your new password.' };
  }, { auth: false });

  // ================= ACCOUNT =================
  route('PUT', '/api/account', async (c) => {
    const name = v.str(c.body.name, 'Name', { max: 100 });
    const email = v.email(c.body.email);
    if (email !== c.user.email.toLowerCase()) {
      const current = typeof c.body.currentPassword === 'string' ? c.body.currentPassword : '';
      if (!current || !(await verifyPassword(current, c.user.password_hash))) {
        throw new HttpError(400, 'Enter your current password to change your email.', 'BAD_PASSWORD');
      }
      const other = get('SELECT id FROM users WHERE email = ? AND id != ?', email, c.user.id);
      if (other) throw new HttpError(409, 'That email is already used by another account.', 'EMAIL_TAKEN');
      run('DELETE FROM password_resets WHERE user_id = ?', c.user.id);
    }
    try {
      run('UPDATE users SET name = ?, email = ? WHERE id = ?', name, email, c.user.id);
    } catch (e) {
      if (/UNIQUE/i.test(String(e.message))) throw new HttpError(409, 'That email is already used by another account.', 'EMAIL_TAKEN');
      throw e;
    }
    return { user: userOut(get('SELECT * FROM users WHERE id = ?', c.user.id)) };
  }, { shop: false });

  route('PUT', '/api/account/password', async (c) => {
    const current = typeof c.body.currentPassword === 'string' ? c.body.currentPassword : '';
    const next = v.password(c.body.newPassword, 'New password');
    if (!(await verifyPassword(current, c.user.password_hash))) {
      throw new HttpError(400, 'Your current password is not correct.', 'BAD_PASSWORD');
    }
    if (await verifyPassword(next, c.user.password_hash)) {
      throw new HttpError(400, 'Choose a password different from your current one.', 'VALIDATION');
    }
    run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(next), c.user.id);
    run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', c.user.id, c.tokenHash); // other devices log out
    return { message: 'Password changed.' };
  }, { shop: false });

  // ================= SHOP =================
  route('GET', '/api/shop', (c) => {
    const s = shopFor(c.user.id);
    if (!s) throw new HttpError(404, 'You have not created a shop yet.', 'NO_SHOP');
    return { shop: shopOut(s) };
  }, { shop: false });

  route('POST', '/api/shop', (c) => {
    if (shopFor(c.user.id)) throw new HttpError(409, 'You already have a shop. Edit it in Settings.', 'SHOP_EXISTS');
    const name = v.str(c.body.name, 'Shop name', { max: 100 });
    const type = v.oneOf(c.body.type || 'Retail shop', 'Shop type', SHOP_TYPES);
    const phone = v.str(c.body.phone, 'Phone', { max: 40, optional: true });
    const address = v.str(c.body.address, 'Location', { max: 200, optional: true });
    const id = Number(run('INSERT INTO shops (owner_user_id, name, type, phone, address, created_at) VALUES (?,?,?,?,?,?)',
      c.user.id, name, type, phone, address, now()).lastInsertRowid);
    c.status = 201;
    return { shop: shopOut(get('SELECT * FROM shops WHERE id = ?', id)) };
  }, { shop: false });

  route('PUT', '/api/shop', (c) => {
    const name = v.str(c.body.name, 'Shop name', { max: 100 });
    const type = v.oneOf(c.body.type, 'Shop type', SHOP_TYPES);
    const phone = v.str(c.body.phone, 'Phone', { max: 40, optional: true });
    const address = v.str(c.body.address, 'Location', { max: 200, optional: true });
    run('UPDATE shops SET name = ?, type = ?, phone = ?, address = ? WHERE id = ?', name, type, phone, address, c.shop.id);
    return { shop: shopOut(get('SELECT * FROM shops WHERE id = ?', c.shop.id)) };
  });

  // ================= CATEGORIES =================
  route('GET', '/api/categories', (c) => ({
    categories: all(
      `SELECT c.id, c.name, COUNT(p.id) AS productCount FROM categories c
         LEFT JOIN products p ON p.category_id = c.id
        WHERE c.shop_id = ? GROUP BY c.id ORDER BY c.name`, c.shop.id),
  }));

  route('POST', '/api/categories', (c) => {
    const name = v.str(c.body.name, 'Category name', { max: 60 });
    if (get('SELECT 1 FROM categories WHERE shop_id = ? AND name = ?', c.shop.id, name)) {
      throw new HttpError(409, `You already have a category called ${name}.`, 'DUPLICATE');
    }
    const id = Number(run('INSERT INTO categories (shop_id, name) VALUES (?,?)', c.shop.id, name).lastInsertRowid);
    c.status = 201;
    return { category: { id, name } };
  });

  route('PUT', '/api/categories/:id', (c) => {
    const id = v.id(c.params.id);
    const name = v.str(c.body.name, 'Category name', { max: 60 });
    if (!get('SELECT 1 FROM categories WHERE id = ? AND shop_id = ?', id, c.shop.id)) throw new HttpError(404, 'Category not found.', 'NOT_FOUND');
    if (get('SELECT 1 FROM categories WHERE shop_id = ? AND name = ? AND id != ?', c.shop.id, name, id)) {
      throw new HttpError(409, `You already have a category called ${name}.`, 'DUPLICATE');
    }
    run('UPDATE categories SET name = ? WHERE id = ? AND shop_id = ?', name, id, c.shop.id);
    return { category: { id, name } };
  });

  route('DELETE', '/api/categories/:id', (c) => {
    const id = v.id(c.params.id);
    const res = run('DELETE FROM categories WHERE id = ? AND shop_id = ?', id, c.shop.id);
    if (!res.changes) throw new HttpError(404, 'Category not found.', 'NOT_FOUND');
    return { ok: true };
  });

  // ================= PRODUCTS =================
  route('GET', '/api/products', (c) => {
    let sql = `${PRODUCT_SELECT} WHERE p.shop_id = ?`;
    const args = [c.shop.id];
    if (c.query.search) { sql += ' AND p.name LIKE ?'; args.push(`%${c.query.search}%`); }
    if (c.query.lowStock === '1') { sql += ' AND p.quantity <= ?'; args.push(LOW_STOCK); }
    sql += ' ORDER BY p.name COLLATE NOCASE';
    return { products: all(sql, ...args).map(productOut), lowStockThreshold: LOW_STOCK };
  });

  route('POST', '/api/products', (c) => {
    const name = v.str(c.body.name, 'Product name', { max: 120 });
    const price = v.int(c.body.sellingPrice, 'Selling price');
    const cost = v.int(c.body.buyingCost, 'Buying cost');
    const qty = v.int(c.body.quantity ?? c.body.openingStock ?? 0, 'Opening stock');
    if (get('SELECT 1 FROM products WHERE shop_id = ? AND name = ?', c.shop.id, name)) {
      throw new HttpError(409, `You already have a product called ${name}.`, 'DUPLICATE');
    }
    const id = tx(db, () => {
      const cat = resolveCategory(c.shop.id, c.body);
      return Number(run(
        `INSERT INTO products (shop_id, category_id, name, selling_price, buying_cost, quantity, opening_stock, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`, c.shop.id, cat, name, price, cost, qty, qty, now(), now()).lastInsertRowid);
    });
    c.status = 201;
    return { product: productOut(loadProduct(c.shop.id, id)) };
  });

  route('GET', '/api/products/:id', (c) => ({ product: productOut(loadProduct(c.shop.id, v.id(c.params.id))) }));

  // Partial update: send only the fields you want to change. "quantity" corrects the stock on hand.
  route('PUT', '/api/products/:id', (c) => {
    const id = v.id(c.params.id);
    const cur = loadProduct(c.shop.id, id);
    const b = c.body;
    const name = b.name !== undefined ? v.str(b.name, 'Product name', { max: 120 }) : cur.name;
    const price = b.sellingPrice !== undefined ? v.int(b.sellingPrice, 'Selling price') : cur.selling_price;
    const cost = b.buyingCost !== undefined ? v.int(b.buyingCost, 'Buying cost') : cur.buying_cost;
    const qty = b.quantity !== undefined ? v.int(b.quantity, 'Stock on hand') : cur.quantity;
    if (get('SELECT 1 FROM products WHERE shop_id = ? AND name = ? AND id != ?', c.shop.id, name, id)) {
      throw new HttpError(409, `You already have a product called ${name}.`, 'DUPLICATE');
    }
    tx(db, () => {
      const cat = b.category !== undefined || b.categoryId !== undefined ? resolveCategory(c.shop.id, b) : cur.category_id;
      run('UPDATE products SET name=?, category_id=?, selling_price=?, buying_cost=?, quantity=?, updated_at=? WHERE id=? AND shop_id=?',
        name, cat, price, cost, qty, now(), id, c.shop.id);
    });
    return { product: productOut(loadProduct(c.shop.id, id)) };
  });

  route('DELETE', '/api/products/:id', (c) => {
    const res = run('DELETE FROM products WHERE id = ? AND shop_id = ?', v.id(c.params.id), c.shop.id);
    if (!res.changes) throw new HttpError(404, 'Product not found.', 'NOT_FOUND');
    return { ok: true }; // past sales are kept: they hold their own copy of the product name and prices
  });

  route('POST', '/api/products/:id/restock', (c) => {
    const id = v.id(c.params.id);
    loadProduct(c.shop.id, id);
    const supplier = v.str(c.body.supplier, 'Supplier', { max: 100, optional: true });
    const purchase = recordPurchase(c.shop.id,
      [{ productId: id, quantity: c.body.quantity, unitCost: c.body.unitCost }], supplier, now());
    c.status = 201;
    return { purchase, product: productOut(loadProduct(c.shop.id, id)) };
  });

  // ================= PURCHASES =================
  route('GET', '/api/purchases', (c) => {
    const limit = Math.min(Math.max(Number(c.query.limit) || 100, 1), 500);
    const rows = all('SELECT * FROM purchases WHERE shop_id = ? ORDER BY purchased_at DESC, id DESC LIMIT ?', c.shop.id, limit);
    if (!rows.length) return { purchases: [] };
    const items = all(`SELECT * FROM purchase_items WHERE purchase_id IN (${rows.map(() => '?').join(',')}) ORDER BY id`, ...rows.map((r) => r.id));
    return { purchases: rows.map((p) => purchaseOut(p, items.filter((i) => i.purchase_id === p.id))) };
  });

  route('POST', '/api/purchases', (c) => {
    const supplier = v.str(c.body.supplier, 'Supplier', { max: 100, optional: true });
    c.status = 201;
    return { purchase: recordPurchase(c.shop.id, c.body.items, supplier, v.time(c.body.purchasedAt)) };
  });

  // ================= SALES =================
  route('GET', '/api/sales', (c) => {
    const from = c.query.from ? v.time(c.query.from, 'From date') : 0;
    const to = c.query.to ? v.time(c.query.to, 'To date') : Number.MAX_SAFE_INTEGER;
    const limit = Math.min(Math.max(Number(c.query.limit) || 100, 1), 500);
    const offset = Math.max(Number(c.query.offset) || 0, 0);
    const count = get('SELECT COUNT(*) AS n FROM sales WHERE shop_id = ?', c.shop.id).n;
    return { sales: loadSales(c.shop.id, { from, to, limit, offset }), count };
  });

  route('POST', '/api/sales', (c) => {
    const method = v.oneOf(c.body.paymentMethod || 'Cash', 'Payment method', PAYMENT_METHODS);
    const note = v.str(c.body.note, 'Note', { max: 300, optional: true });
    const sale = recordSale(c.shop.id, c.body.items, method, note);
    c.status = 201;
    return { sale };
  });

  route('GET', '/api/sales/:id', (c) => ({ sale: saleByIdOrThrow(c.shop.id, v.id(c.params.id)) }));

  // ================= EXPENSES =================
  const expenseOut = (e) => ({ id: e.id, description: e.description, amount: e.amount, spentAt: e.spent_at });

  route('GET', '/api/expenses', (c) => {
    const limit = Math.min(Math.max(Number(c.query.limit) || 200, 1), 1000);
    return { expenses: all('SELECT * FROM expenses WHERE shop_id = ? ORDER BY spent_at DESC, id DESC LIMIT ?', c.shop.id, limit).map(expenseOut) };
  });

  route('POST', '/api/expenses', (c) => {
    const description = v.str(c.body.description, 'Description', { max: 200 });
    const amount = v.int(c.body.amount, 'Amount', { min: 1 });
    const spentAt = v.time(c.body.spentAt, 'Date');
    const id = Number(run('INSERT INTO expenses (shop_id, description, amount, spent_at) VALUES (?,?,?,?)', c.shop.id, description, amount, spentAt).lastInsertRowid);
    c.status = 201;
    return { expense: expenseOut(get('SELECT * FROM expenses WHERE id = ?', id)) };
  });

  route('PUT', '/api/expenses/:id', (c) => {
    const id = v.id(c.params.id);
    const cur = get('SELECT * FROM expenses WHERE id = ? AND shop_id = ?', id, c.shop.id);
    if (!cur) throw new HttpError(404, 'Expense not found.', 'NOT_FOUND');
    const description = c.body.description !== undefined ? v.str(c.body.description, 'Description', { max: 200 }) : cur.description;
    const amount = c.body.amount !== undefined ? v.int(c.body.amount, 'Amount', { min: 1 }) : cur.amount;
    const spentAt = c.body.spentAt !== undefined ? v.time(c.body.spentAt, 'Date') : cur.spent_at;
    run('UPDATE expenses SET description = ?, amount = ?, spent_at = ? WHERE id = ? AND shop_id = ?', description, amount, spentAt, id, c.shop.id);
    return { expense: expenseOut(get('SELECT * FROM expenses WHERE id = ?', id)) };
  });

  route('DELETE', '/api/expenses/:id', (c) => {
    const res = run('DELETE FROM expenses WHERE id = ? AND shop_id = ?', v.id(c.params.id), c.shop.id);
    if (!res.changes) throw new HttpError(404, 'Expense not found.', 'NOT_FOUND');
    return { ok: true };
  });

  // ================= DASHBOARD =================
  // ?tz= is the browser's getTimezoneOffset() so "today" matches the owner's clock.
  route('GET', '/api/dashboard', (c) => {
    const sid = c.shop.id;
    let tz = Number(c.query.tz);
    if (!Number.isInteger(tz) || tz < -840 || tz > 840) tz = 0;

    const sales = get('SELECT COALESCE(SUM(total),0) AS revenue, COALESCE(SUM(cost_total),0) AS cogs, COUNT(*) AS n FROM sales WHERE shop_id = ?', sid);
    const spent = get('SELECT COALESCE(SUM(amount),0) AS t FROM expenses WHERE shop_id = ?', sid).t;
    const stock = get('SELECT COALESCE(SUM(quantity * buying_cost),0) AS value, COUNT(*) AS n, COALESCE(SUM(opening_stock),0) AS opening FROM products WHERE shop_id = ?', sid);
    const low = all('SELECT id, name, quantity FROM products WHERE shop_id = ? AND quantity <= ? ORDER BY quantity, name', sid, LOW_STOCK);
    const top = all(
      `SELECT si.product_name AS name, SUM(si.line_total) AS revenue, SUM(si.quantity) AS units
         FROM sale_items si JOIN sales s ON s.id = si.sale_id
        WHERE s.shop_id = ? GROUP BY si.product_name ORDER BY revenue DESC LIMIT 5`, sid);

    const localDay = (t) => new Date(t - tz * 60000).toISOString().slice(0, 10);
    const days = [...Array(7)].map((_, i) => ({ date: localDay(now() - (6 - i) * DAY), total: 0 }));
    for (const s of all('SELECT sold_at, total FROM sales WHERE shop_id = ? AND sold_at >= ?', sid, now() - 8 * DAY)) {
      const d = days.find((x) => x.date === localDay(s.sold_at));
      if (d) d.total += s.total;
    }

    return {
      revenue: sales.revenue,
      cogs: sales.cogs,
      grossProfit: sales.revenue - sales.cogs,
      expenses: spent,
      netProfit: sales.revenue - sales.cogs - spent,
      salesCount: sales.n,
      stockValue: stock.value,
      lowStock: low,
      lowStockThreshold: LOW_STOCK,
      topProducts: top,
      last7: days,
      onboarding: {
        hasProducts: stock.n > 0,
        hasOpeningStock: stock.opening > 0,
        hasSale: sales.n > 0,
        advisorOpened: !!c.shop.advisor_opened,
      },
    };
  });

  // ================= ADVISOR =================
  route('GET', '/api/advisor', (c) => {
    run('UPDATE shops SET advisor_opened = 1 WHERE id = ?', c.shop.id);
    return { tips: buildAdvice(db, c.shop.id, LOW_STOCK) };
  });

  // ================= DEMO DATA =================
  // The cooking-oil example from the user journey: 20 bottles bought at 8,000, sold at 10,000, 3 sold.
  route('POST', '/api/demo/cooking-oil', (c) => {
    if (get('SELECT 1 FROM products WHERE shop_id = ? AND name = ?', c.shop.id, 'Cooking oil')) {
      throw new HttpError(409, 'The cooking oil example is already loaded.', 'DUPLICATE');
    }
    const pid = tx(db, () => Number(run(
      `INSERT INTO products (shop_id, category_id, name, selling_price, buying_cost, quantity, opening_stock, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`, c.shop.id, resolveCategory(c.shop.id, { category: 'Groceries' }), 'Cooking oil', 10000, 8000, 20, 20, now(), now()).lastInsertRowid));
    const sale = recordSale(c.shop.id, [{ productId: pid, quantity: 3 }], 'Cash', '');
    c.status = 201;
    return { product: productOut(loadProduct(c.shop.id, pid)), sale };
  });

  return { routes, authenticate, shopFor };
}

module.exports = { buildRoutes };
