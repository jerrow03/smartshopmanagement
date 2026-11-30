# SmartShop

Shop management, sales analytics and an AI business advisor for small shops (UGX by default).

```
smartshop/
├── frontend/   the website (HTML, CSS, JavaScript)
├── backend/    the server: API + SQLite database (no packages to install)
└── mobile/     the Android & iOS mobile app (Capacitor)
```

## Run it

You need **Node.js 22.13 or newer** (`node -v` shows your version). In Termux: `pkg install nodejs` or `pkg upgrade nodejs`.

```bash
cd smartshop/backend
npm start
```

Open **http://localhost:3000**. The backend serves the website too, so there is nothing else to start, nothing to install, and no CORS setup.

The database is created automatically at `backend/data/smartshop.db`. Back up that one file to back up everything.

To open it on another phone or laptop on the same Wi-Fi, use the `On your Wi-Fi` address printed when the server starts.

Run the tests with `npm test` (inside `backend`).

## Why login and sign-up work reliably

- The website finds the backend by itself (its own address first, then `localhost:3000`), so no address needs configuring.
- Every error comes from the server in plain words: "Email or password is incorrect", "That email is already registered", "Only 17 Cooking oil in stock". If the backend is not running, the login page says so and has a **Try again** button.
- No dependencies means nothing can fail at `npm install`, and no native code has to compile in Termux.

## Settings (all optional)

Copy `backend/.env.example` to `backend/.env` and change what you need: port, database location, session length, and whether the password reset code is shown in the demo.

## Forgot password and email

No email service is connected yet. The 6-digit reset code is printed in the server terminal, and while `RESET_CODE_IN_RESPONSE=true` the website also shows it on screen. Before real customers use the app, set it to `false` and send the code from `backend/src/mailer.js` (one small function to fill in with your email provider).

## How shop data stays private

Each user owns one shop. Every business table has a `shop_id`, and the server works out the shop from the logged-in user, never from anything the browser sends. Asking for another shop's product, sale or expense returns "not found". The test suite proves this with two shops. Prices are also read from the database when a sale is recorded, so the browser cannot change them.

## API

All paths start with `/api`. Send `Authorization: Bearer <token>` (from register or login) on everything except the public routes. Bodies and responses are JSON. Errors look like `{ "error": "message for the user", "code": "MACHINE_CODE" }`.

**Public**

| Method | Path | Purpose |
| --- | --- | --- |
| GET | /health | Is the server running |
| POST | /auth/register | `{name, email, password}` → `{token, user, shop}` |
| POST | /auth/login | `{email, password}` → `{token, user, shop}` |
| POST | /auth/forgot | `{email}` → issues a reset code |
| POST | /auth/reset | `{email, code, password}` → sets the new password |

**Account** (login needed)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | /auth/me | Current user and shop |
| POST | /auth/logout | End this session |
| PUT | /account | `{name, email, currentPassword?}` (password needed only to change email) |
| PUT | /account/password | `{currentPassword, newPassword}` (logs out other devices) |
| GET / POST / PUT | /shop | Read, create, update `{name, type, phone, address}` |

**Shop data** (login and a shop needed)

| Method | Path | Purpose |
| --- | --- | --- |
| GET / POST | /categories | List, create |
| PUT / DELETE | /categories/:id | Rename, delete |
| GET | /products | `?search=` `?lowStock=1` |
| POST | /products | `{name, category, sellingPrice, buyingCost, quantity}` |
| GET / PUT / DELETE | /products/:id | Read, edit (send only changed fields; `quantity` corrects stock), delete |
| POST | /products/:id/restock | `{quantity, unitCost?, supplier?}` adds stock and records a purchase |
| GET / POST | /purchases | History; `{supplier, items:[{productId, quantity, unitCost?}]}` |
| GET | /sales | `?from=` `?to=` `?limit=` `?offset=` |
| POST | /sales | `{items:[{productId, quantity}], paymentMethod, note}` reduces stock, all or nothing |
| GET | /sales/:id | One sale with its items |
| GET / POST | /expenses | List, `{description, amount, spentAt?}` |
| PUT / DELETE | /expenses/:id | Edit, delete |
| GET | /dashboard | `?tz=` totals, profit, stock value, low stock, top products, last 7 days |
| GET | /advisor | Advice from your recorded data |
| POST | /demo/cooking-oil | Loads the cooking-oil example from the user journey |

## Database

SQLite, created from `backend/src/db.js`:

`users` · `sessions` · `password_resets` · `shops` · `categories` · `products` · `sales` · `sale_items` · `purchases` · `purchase_items` · `expenses`

Sale and purchase lines keep their own copy of the product name and prices, so history stays correct when a product is renamed, repriced or deleted. A database rule also stops stock from ever going below zero.

## Not built yet

Customers and debt tracking, separate payment records, goals, notifications, staff roles (Manager, Salesperson, Accountant), reports export, and multiple shops per user. The database and API are laid out so these can be added without changing what exists.

## Before going live

Put the server behind HTTPS (for example Caddy or nginx, or a host that provides it), connect real email for password resets, set `RESET_CODE_IN_RESPONSE=false`, restrict `CORS_ORIGIN` to your website's address if it is hosted separately, and back up `data/smartshop.db`.
