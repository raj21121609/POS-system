# TRINETRA QuickPick — MVP

Mobile-first ordering, slot capacity, online payment, QR/OTP pickup, kitchen display and
ingredient tracking for small takeaway sellers. Built from **PDR v1.0** and **TDR v1.0**
(18 Dec 2026) for the Virar momo-seller pilot, on a multi-tenant, multi-branch foundation.

## Run it

Requires **Node.js 22.18+** (runs TypeScript directly — no build step). Nothing else: locally the
database is an embedded PostgreSQL (PGlite) stored in `./data/pg`.

```powershell
npm install
npm start
```

| What | URL |
|---|---|
| Customer store (order ahead) | http://localhost:8080/s/virar-momos |
| Stall QR (walk-in, ASAP only) | http://localhost:8080/s/virar-momos?walkin=1 |
| Seller POS / dashboard | http://localhost:8080/pos |
| Kitchen display (tablet) | http://localhost:8080/kds |
| TRINETRA admin | http://localhost:8080/admin |

**Demo logins (development seed only)** — password for all: `quickpick-demo`

| Role | Mobile |
|---|---|
| Platform admin | 9000000000 |
| Owner | 9000000001 |
| Manager | 9000000002 |
| Cashier | 9000000003 |
| Kitchen | 9000000004 |
| Owner of a 2nd tenant (isolation demo) | 9100000001 |

Payments run against a **mock gateway** in development: the checkout page lets you choose
"success" or "failure", and the server receives an HMAC-signed webhook exactly like Razorpay's.

**Trying a full order yourself**
* *Customer pre-order:* open the store, add items, tap the cart, choose **Schedule** and pick a time, pay. You land on the order page with the pickup QR + OTP.
* *Counter (POS) order:* Seller POS → **New order** → add items → **Pickup time** (ASAP or a pre-order slot) → **Create order**. Either scan the QR with a phone on the same Wi-Fi, or tap **Open payment page on this screen**. The POS dialog turns green ("Paid") by itself.
* *Then:* Kitchen display → Start → Ready; Seller POS → **Pickup** tab → order number + OTP → Hand over.

**Customer terms (shown before every payment; the customer must tick "I agree")**
* *Not collected in time:* the order becomes a no-show, goes on sale automatically as a discounted deal (default 30% off, 60 min), and the original payment is **not refunded**.
* *Cancelling a paid pre-order:* online, only until **3 hours** before the pickup time, while the kitchen has not started. **75%** is refunded; **25%** is kept as a cancellation charge. Discounted deals cannot be cancelled.
* All numbers are in Settings (owner); the terms text follows them automatically.

**Discounted deals**
* *Customers:* store page → **🔥 Deals** chip / "Discounted deals · ready now" section → **Grab deal** → pay → ready immediately with QR/OTP.
* *Staff:* Live orders → "🔥 Not collected · discounted deals" → **Sell at counter** (shows a payment QR for the person at the counter) or **Remove offer**.

**Staff features**
* *No-show resale:* Live orders → "No-shows · sell to other customers" → **Sell at discount…** (default 30% off, 60 min). Customers see it under "🔥 Ready now · discounted" and may buy it; only one buyer can get it, it is Ready as soon as paid, and the original no-show is not refunded.
* *Slot alarm + sounds:* the POS and kitchen screens ring and show a red banner at every pickup slot start (every 15 min) with what is due and what is late, and chime on every newly accepted (paid) order. Tap the page once (or 🔔) to allow sound.
* *Reject an order:* owner, manager or kitchen → **Reject** (kitchen card or order details) → the customer gets a full refund and sees the reason; tick items to mark them sold out at the same time.
* *Sold out at any time:* kitchen **🚫 Sold out / stock** button, or the Menu tab switch (owner/manager).
* *Menu editor (owner/manager):* Menu tab → **+ Add new item** (sizes, add-ons, new category), **Edit**, **Remove from menu**, and **% Offer** (discount, label, optional end time). The server applies offers to every price.

`npm run reset` wipes the local database and re-seeds. QR codes for phones use this PC's Wi-Fi address
automatically (printed at startup); if Windows Firewall asks, allow Node on private networks. To force
an address, start with `$env:PUBLIC_URL="http://<address>:8080"; npm start`.

```powershell
npm test          # 22 end-to-end acceptance tests (HTTP + real PostgreSQL semantics)
npm run typecheck # strict TypeScript
```

## What is built (PDR §6 → implementation)

| Area | Status |
|---|---|
| Customer PWA: store page, open/closed, categories, veg/non-veg, variants, add-ons, cart, server quote, ASAP/scheduled slot picker, pay, live tracking, QR + OTP, recent orders, offline banner, installable | ✅ |
| One order engine for online, stall-QR walk-in and POS walk-in (same pricing, slot, payment, inventory services) | ✅ |
| Immutable order snapshots (name, SKU, options, price, tax, recipe version) | ✅ |
| Slot engine: configurable duration/hours/lead time/horizon/hold/holidays; capacity = **plates the kitchen can make per slot** (each momo plate = 1, any size; drinks = 0; set per item) **and** pickup count; atomic conditional update + DB `CHECK` constraint; unpaid hold expiry; ASAP never bypasses rules; close/reopen/resize slots | ✅ |
| Payments: server-side gateway order, signed-webhook verification on raw body, event + payment-id dedup, out-of-order handling, amount/currency check, reconciliation job + `/payments/verify` (gateway API, never the browser), late-payment reallocate-or-refund, separately tracked refunds + refund worker, partial refunds | ✅ (Razorpay adapter written; needs live keys to test) |
| Pickup: 256-bit opaque QR + 6-digit OTP, only hashes stored, one-time atomic redemption, OTP attempt lockout, reissue with audit, branch check | ✅ |
| No-show: repeat-safe job after configurable grace; no auto refund/stock reversal; override needs reason + audit | ✅ |
| Kitchen display: deadline-sorted columns, timers, overdue flags, sound alert, live updates, reconnect resync, no customer phone numbers | ✅ |
| Inventory: ingredients with base units + conversions, versioned recipes, append-only ledger (DB rules block UPDATE/DELETE), reserve on confirm → consume on prep → release on cancel, low-stock alerts, confirmed demand vs walk-in buffer, manual entries with reason | ✅ |
| Reports: gross/net/tax/refunds, AOV, channels, product mix, slot utilisation, payment status, prep time; inventory opening/purchases/reserved/consumed/wastage/closing | ✅ |
| Multi-tenant + RBAC: tenant derived from membership, every query scoped, owner/manager/cashier/kitchen permissions enforced server-side, platform admin with time-bound audited read-only support grants | ✅ |
| Realtime: Socket.IO rooms chosen by the server, transactional outbox publisher, events are hints and clients refetch | ✅ |
| Security basics: hashed passwords (scrypt) and session tokens, rate limits, CSP and security headers, input validation, idempotency keys, no client-trusted money/tenant/payment status | ✅ |

## Architecture

```
apps/api/src
  app.ts                 composition root: routes, static apps, Socket.IO, workers
  db/                    PostgreSQL access (pg in prod, PGlite locally), migrations, seed
  modules/
    identity/            sessions, memberships, role permissions
    tenant/settings.ts   branch operating rules (every PDR §13 open decision is a setting)
    catalog/             menu + server-side pricing/quote
    scheduling/          slot generation, availability, atomic capacity
    order/               order engine, state machine (single owner of transitions), jobs
    payment/             gateway adapters (Razorpay, mock), webhook, reconciliation, refunds
    pickup/              QR/OTP credentials and redemption
    inventory/           ledger, reservations, consumption, PrepSense overview
    reporting/           daily + inventory reports
    audit/               append-only audit log + outbox writer
apps/web                 customer PWA, seller POS, kitchen display, admin (vanilla JS, no build)
tests                    acceptance + realtime tests
```

Key invariants and where they are enforced:

* **No over-booking** — `UPDATE time_slots … WHERE used + n <= max` (row-locked) plus `CHECK (used BETWEEN 0 AND max)`.
* **No confirmation without verified payment** — only `recordCapture()` (signed webhook or gateway API) calls `confirmAfterPayment()`.
* **No duplicate confirmation** — unique `(gateway, event_id)`, unique gateway payment id, conditional state transitions.
* **No double collection** — `UPDATE pickup_credentials … WHERE redeemed_at IS NULL` inside a transaction holding the order row lock.
* **No cross-tenant access** — tenant from session membership; all queries filter `tenant_id`; tested.
* **Snapshots never change** — order items copy everything needed; reports never read the live catalog.

## Deliberate deviations from the TDR (and why)

| TDR says | Built | Reason / path back |
|---|---|---|
| NestJS + Next.js + Prisma | Typed Node modules + raw SQL + vanilla-JS PWAs | Runs with only Node (no build), and the correctness rules live in SQL where they are easiest to review. Module boundaries match TDR §4, so moving each into a NestJS module is mechanical. |
| Redis + BullMQ jobs | In-process interval workers with overlap guards; all jobs are repeat-safe conditional updates | Fine for a one-seller pilot on one instance. For multiple instances, move workers to BullMQ (or add `pg_try_advisory_lock`) and the rate limiter to Redis. |
| Access + rotated refresh tokens, optional MFA | Opaque 12-hour session tokens (hashed, revocable) | Simpler for shared stall devices. Add refresh rotation + owner MFA before scaling. |
| PostgreSQL RLS as defence in depth | Service-layer scoping + isolation tests | Add RLS policies keyed on a `SET app.tenant_id` per transaction. |

## Before a production pilot (not done here)

1. **Seller sign-off on PDR §13 decisions** — the menu, prices, recipes, slot length, capacities, hold time, grace period, refund policy and tax treatment in `seed.ts` are placeholders.
2. **Razorpay** — seller KYC/merchant account, then set `PAYMENT_GATEWAY=razorpay`, keys and webhook secret; configure the webhook for `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, `refund.failed`; run end-to-end in Razorpay test mode.
3. **Managed PostgreSQL** with backups + a completed restore drill (PDR §10); set `DATABASE_URL`.
4. Re-run the concurrency tests against real PostgreSQL (PGlite serialises transactions, so locally the race test proves the logic, not multi-connection behaviour).
5. TLS (reverse proxy), `TRUST_PROXY=true`, real secrets (`CREDENTIAL_PEPPER`, `PAYMENT_WEBHOOK_SECRET`), privacy notice and retention rules, tax/legal review.
6. Not yet built: guest phone OTP verification, SMS/WhatsApp notifications, staff management UI, recipe/product creation UI (APIs exist for recipes), menu images upload, CI pipeline, load test at peak volume.

## Configuration

See `.env.example`. Production refuses to start with development secrets, the mock gateway, or no `DATABASE_URL`.

## API

Base path `/api/v1`, JSON, integer paise, ISO-8601 times. Mutations that create orders/payments accept
`Idempotency-Key`. Customer order endpoints need the `X-Order-Key` returned at order creation.

* Customer: `GET /stores/:slug`, `GET /stores/:slug/menu`, `GET /stores/:slug/slots?points=`, `POST /orders/quote`, `POST /orders`, `GET /orders/:id`, `GET /orders/:id/status`, `POST /orders/:id/cancel`
* Payments: `POST /payments/create`, `POST /payments/verify`, `POST /payments/webhook`, `GET /payments/:id`, `POST /payments/:id/refund`
* Auth: `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`
* Seller: `GET /seller/dashboard`, `GET|POST /seller/orders`, `GET /seller/orders/:id`, `PATCH /seller/orders/:id/status`, `POST /seller/orders/:id/no-show-override`, `POST /seller/orders/:id/reissue-pickup`, `POST /seller/pickup/verify|collect`, `GET /seller/kitchen`, `GET /seller/slots`, `PATCH /seller/slots/:id`, `POST /seller/slots/generate`, `GET /seller/inventory`, `POST /seller/inventory/adjust`, `GET /seller/inventory/movements`, `GET|PATCH /seller/products(/:id)`, `POST /seller/recipes`, `GET|PATCH /seller/settings`, `GET /seller/reports/daily|inventory`, `GET /seller/audit`, `GET /seller/store-qr.svg`
* Admin: `GET|POST /admin/tenants`, `PATCH /admin/tenants/:id`, `POST /admin/tenants/:id/suspend|activate|support-access`, `GET /admin/system/health`
