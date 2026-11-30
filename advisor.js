'use strict';

const ugx = (n) => 'UGX ' + Math.round(n).toLocaleString('en-UG');

// Rule-based advice that uses only data the shop has recorded. It never guesses.
function buildAdvice(db, shopId, lowStock = 5) {
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);

  const salesCount = one('SELECT COUNT(*) AS n FROM sales WHERE shop_id = ?', shopId).n;
  if (salesCount < 3) {
    return [{
      kind: 'info',
      title: 'Not enough data yet',
      detail: 'Record at least 3 sales and the Advisor can spot patterns. Until then any advice would be a guess.',
    }];
  }

  const tips = [];

  const top = one(
    `SELECT si.product_name AS name, SUM(si.quantity) AS units
       FROM sale_items si JOIN sales s ON s.id = si.sale_id
      WHERE s.shop_id = ? GROUP BY si.product_name ORDER BY units DESC LIMIT 1`, shopId);
  if (top) tips.push({ kind: 'info', title: `Your best seller is ${top.name}`, detail: `You have sold ${top.units} units. Keep it well stocked.` });

  for (const p of all('SELECT name, quantity FROM products WHERE shop_id = ? AND quantity <= ? ORDER BY quantity, name', shopId, lowStock)) {
    tips.push({ kind: 'stock', title: `Restock ${p.name}`, detail: `Only ${p.quantity} left. Buy more before it runs out.` });
  }

  for (const p of all(
    'SELECT name FROM products WHERE shop_id = ? AND selling_price > 0 AND (selling_price - buying_cost) * 1.0 / selling_price < 0.15', shopId)) {
    tips.push({ kind: 'pricing', title: `Check the price of ${p.name}`, detail: 'Its margin is under 15%. After other costs you may be losing money on it.' });
  }

  for (const p of all(
    `SELECT p.name, p.quantity, p.buying_cost FROM products p
      WHERE p.shop_id = ? AND p.quantity > 0
        AND NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.product_id = p.id)`, shopId)) {
    tips.push({ kind: 'stock', title: `${p.name} has not sold`, detail: `You have ${ugx(p.quantity * p.buying_cost)} tied up in it. Consider a small discount.` });
  }

  const money = one('SELECT COALESCE(SUM(total),0) AS rev, COALESCE(SUM(cost_total),0) AS cogs FROM sales WHERE shop_id = ?', shopId);
  const spent = one('SELECT COALESCE(SUM(amount),0) AS t FROM expenses WHERE shop_id = ?', shopId).t;
  if (spent > money.rev - money.cogs) {
    tips.push({ kind: 'expenses', title: 'Expenses are higher than gross profit', detail: 'Review your biggest expenses before spending more.' });
  }

  return tips;
}

module.exports = { buildAdvice };
