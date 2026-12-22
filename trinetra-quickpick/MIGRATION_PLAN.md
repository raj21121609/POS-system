# TRINETRA QuickPick — Architecture Migration Plan (Vercel + Supabase)

**Structure:** Consolidated 3-Phase Migration Plan
**Repository Audit:** Complete (`npm run typecheck` passes; `npm test` passes **33 / 33** baseline tests).

## Migration Roadmap (3 Major Phases)

### PHASE 1 — FOUNDATION & DATABASE
- Supabase project and CLI configuration (`supabase/config.toml`).
- PostgreSQL schema and migrations (`supabase/migrations/20261220000001..006`).
- Database PL/pgSQL RPCs for atomic multi-statement business operations (order creation, payment capture/reconciliation, pickup redemption, cancellation/refunds, surplus resale, inventory adjustments, slot generation).
- Row Level Security (RLS), tenant/branch isolation, and append-only ledger enforcement.
- Authentication (`scrypt` + 12h SHA-256 sessions) and membership-based RBAC (`owner`, `manager`, `cashier`, `kitchen`, `support`, `platform_admin`) + `SECURITY_AUDIT.md`.
- Database integration tests verifying migrations, RLS, RPCs, concurrency, and invariants.

### PHASE 2 — BACKEND & FRONTEND MIGRATION
- Migrate API modules to Supabase Edge Functions (Deno) with shared validation, error handling, logging, and authorization.
- Replace Socket.IO with Supabase Realtime (private channels, DB-triggered Broadcast invalidations, reconnection, fallback polling).
- Replace in-process `setInterval` workers with Supabase Cron (`pg_cron` + `pg_net` + Supabase Vault) and advisory-lock overlap protection.
- Migrate `apps/web/shared/api.js` and connect all 4 existing vanilla-JS PWAs (Customer, Seller POS, Kitchen Display, Admin) without UI redesign.
- Keep Razorpay integration deferred and production payments disabled until manually configured.

### PHASE 3 — TESTING & DEPLOYMENT
- Complete automated and local Supabase integration testing (`supabase start` + Edge Functions + Realtime + Cron).
- Finalize security and concurrency audit.
- Production configuration (`.env.example`, `vercel.json`, `DEPLOYMENT_GUIDE.md`, `SUPABASE_SETUP.md`, `VERCEL_SETUP.md`).
- Deploy Supabase migrations, Edge Functions, Cron jobs, and secrets.
- Deploy all 4 frontends on Vercel and verify end-to-end workflows.

---

## 1. Existing Architecture

TRINETRA QuickPick is currently a **single-process Node.js (`>=22.18`) modular monolith**:
- **Entrypoint & Composition:** `apps/api/src/main.ts` and `apps/api/src/app.ts` run a `node:http` server serving `/api/v1/*` JSON endpoints, static vanilla-JS PWAs (`apps/web/*`), a development mock payment checkout (`/mock-gateway/*`), and a `socket.io` WebSocket server.
- **Database:** `apps/api/src/db/db.ts` connects to PostgreSQL (`pg`) in production or embedded `@electric-sql/pglite` (`./data/pg`) locally. Four SQL migrations (`001_init.sql` – `004_capacity_in_plates.sql`) define **29 tables**, append-only rules (`stock_movements_no_update/delete`, `audit_logs_no_update/delete`), and capacity `CHECK` constraints (`used_prep_points BETWEEN 0 AND max_prep_points`, `used_pickups BETWEEN 0 AND max_pickups`).
- **Domain Modules (`apps/api/src/modules/`):**
  - `identity/identity.ts`: Custom `scrypt` password hashing, 12-hour opaque SHA-256-hashed bearer tokens in `sessions`, `memberships` RBAC (`owner`, `manager`, `cashier`, `kitchen`), and time-bound `support_access_grants` (`support` role).
  - `tenant/settings.ts`: Branch operating rules (`slotMinutes`, `holdMinutes`, `graceMinutes`, `taxBps`, `feePaise`, `cancelCutoffHours`, `cancelRefundPct`, `surplusDiscountPct`, `surplusOfferMinutes`, hours, holidays).
  - `catalog/catalog.ts`: Menu retrieval, server-side quote calculation (`buildQuote`), percentage menu offers (`offer_pct`, `offer_ends_at`).
  - `scheduling/slots.ts`: Branch-local timezone slot generation, availability queries, and atomic capacity holds (`slot_reservations`).
  - `order/orders.ts`, `order/state.ts`, `order/surplus.ts`: Single order engine for `online`, `walkin_self`, and `walkin_pos`; conditional state transitions (`UPDATE ... WHERE id = $1 AND status = $2`); `withIdempotency`; no-show resale (`surplus_offers`).
  - `payment/gateway.ts`, `payment/payments.ts`: `PaymentGateway` interface with `mockGateway` (dev) and `razorpayGateway` (stubbed for future keys), HMAC webhook deduplication (`payment_webhook_events`), server-side reconciliation, and separate `refunds` tracking.
  - `pickup/pickup.ts`: 256-bit QR token + 6-digit OTP hashed with `CREDENTIAL_PEPPER`, 5-attempt OTP lockout, atomic single-use redemption (`WHERE redeemed_at IS NULL`).
  - `inventory/inventory.ts`: Versioned recipes, `inventory_balances` projection + append-only `stock_movements` ledger, reserve → consume → release lifecycle.
  - `reporting/reports.ts`: Daily sales/channel/product/slot reports and daily inventory opening/closing reports.
  - `audit/audit.ts`: Append-only `audit_logs` and `outbox_events` writer.
- **Realtime:** Transactional `outbox_events` polled every `500ms` and broadcast over Socket.IO to server-assigned rooms (`b:<branchId>`, `o:<orderId>`).
- **Background Workers:** In-process `setInterval` loops with overlap guards for hold expiry (`15s`), no-show detection (`60s`), outbox publishing (`500ms`), payment reconciliation (`120s`), refund processing (`30s`), and slot generation (`15m`).
- **Frontend (`apps/web/`):** Four vanilla HTML/CSS/JS apps (`customer`, `seller`, `kitchen`, `admin`) sharing `shared/api.js`, `shared/app.css`, `shared/sound.js`, `sw.js`, and `manifest.webmanifest`.

---

## 2. Target Architecture

- **Vercel (Static / Edge Rewrite Hosting):** Hosts `apps/web/*` (Customer PWA, Seller POS, Kitchen Display, Admin Console) with `vercel.json` URL rewrites preserving `/s/:slug`, `/s/:slug/o/:id`, `/pay/:id`, `/pos`, `/kds`, `/admin`, `/sw.js`, and `/manifest.webmanifest`. Zero framework migration; vanilla JS remains intact.
- **Supabase PostgreSQL:** Primary database preserving all 29 tables, constraints, indexes, and append-only rules, plus **PL/pgSQL transactional RPCs** for multi-statement atomic operations and **Row Level Security (RLS)** on all tables.
- **Supabase Edge Functions (Deno):** Replaces `apps/api/src/app.ts` HTTP routes. Grouped by domain module, sharing portable TypeScript utilities (`_shared/`). Uses `SUPABASE_SERVICE_ROLE_KEY` server-side only after authenticating the caller (`Bearer` session token or `X-Order-Key`).
- **Supabase Realtime:** Replaces Socket.IO. Database triggers on `orders`, `time_slots`, `products`, and `surplus_offers` (or `outbox_events`) emit invalidation notifications via **Supabase Realtime Broadcast** on private channels (`branch:<branch_id>`, `order:<order_id>`), authorized via `realtime.messages` RLS or Edge Function-minted short-lived channel tokens. Clients refetch fresh data via Edge Functions and fall back to polling if disconnected.
- **Supabase Cron (`pg_cron`) + `pg_net` + Supabase Vault:** Replaces in-process `setInterval` workers. Pure-SQL jobs (`expire_holds`, `detect_no_shows`, `generate_slots`) run directly in PostgreSQL via `pg_cron` with advisory locks (`pg_try_advisory_lock`). HTTP/external-gateway jobs (`reconcile_payments`, `process_refunds`) invoke Edge Functions via `pg_net` using secrets stored in **Supabase Vault**.

---

## 3. Runtime Incompatibilities Identified (Node.js → Deno Edge Runtime)

| Existing Dependency / API | Where Used | Why Incompatible with Edge Functions | Migration Solution |
|---|---|---|---|
| `node:http` (`createServer`) | `app.ts`, `lib/http.ts` | Edge Functions use `Deno.serve` Web Standard `Request`/`Response`. | Replace custom `Router` with Web Standard `Request` → `Response` router in `_shared/http.ts`. |
| `node:fs` / `node:path` | `app.ts` (static PWAs), `db.ts` (migrations), `seed.ts` | No local static web serving needed in Edge Functions; no local disk persistence. | Vercel serves `apps/web/*`; Supabase CLI manages `supabase/migrations/`. |
| `node:os` (`networkInterfaces`) | `config.ts` (`phoneUrl`) | No host LAN interface discovery in Edge Functions. | Use `PUBLIC_URL` env var (Vercel/custom domain URL) for QR links. |
| `node:crypto` (`scryptSync`, `timingSafeEqual`, `createHmac`, `randomBytes`, `randomInt`) | `lib/util.ts` | `scryptSync` is Node-specific (must match existing `scrypt$<salt>$<hash>` format for existing users). | Use Web Crypto API (`crypto.subtle`) for SHA-256, HMAC-SHA256, and `crypto.getRandomValues`; use `node:crypto` via Deno's `node:crypto` compatibility layer (supported in Supabase Edge Runtime) **or** a portable pure-TS/WASM `scrypt` verified against existing hashes. |
| `@electric-sql/pglite` & `pg` | `db/db.ts` | PGlite is local WASM; `pg` TCP pooling hits connection limits in serverless. | Use `@supabase/supabase-js` (service role) for RPCs/queries, or `npm:pg` / Deno `postgres` over Supabase **Transaction Pooler (Supavisor)** for direct SQL when needed; keep PGlite only for fast local unit tests. |
| `socket.io` / `socket.io-client` | `app.ts`, `shared/api.js` | Stateful WebSocket server cannot run in stateless Edge Functions. | Replace with `@supabase/supabase-js` Realtime client (`supabase.channel(...)`) and DB Broadcast triggers. |
| `qrcode` (`QRCode.toString`) | `app.ts` | Check Node canvas/stream assumptions. | Use `npm:qrcode` (SVG string mode works in Deno without canvas) or pure-TS QR SVG library. |
| `setInterval` workers & in-memory `RateLimiter` | `app.ts`, `lib/http.ts` | Edge Functions are ephemeral; in-memory `Map` rate limits and timers do not persist across isolates. | Move scheduled jobs to `pg_cron` + PostgreSQL advisory locks; move rate limiting to PostgreSQL/Upstash or Edge-level throttling table/RPC. |
| In-memory `MockGateway.orders` `Map` | `payment/gateway.ts` | Ephemeral isolate memory loses mock checkout state between requests. | Store mock checkout state in `payments` / `payment_webhook_events` (dev-only) or a dev-only `mock_gateway_orders` table when `PAYMENT_GATEWAY=mock` in local dev. |

---

## 4. Module-by-Module Migration Map

| Existing Module | Target Location | Migration Strategy |
|---|---|---|
| `apps/api/src/db/migrations/001..004` | `supabase/migrations/` | Port all 29 tables, constraints, indexes, and rules intact; add RLS policies, `cron_job_runs` observability table, and PL/pgSQL transactional RPCs. |
| `modules/identity/identity.ts` | `supabase/functions/auth/` + `_shared/auth.ts` | Preserve `scrypt` password hashing, 12h SHA-256 `sessions`, `memberships` RBAC, and `support_access_grants`. Add `/auth/login`, `/auth/logout`, `/auth/me` + Realtime channel token/auth helper. |
| `modules/tenant/settings.ts` | `supabase/functions/_shared/settings.ts` | Direct portable TypeScript port. |
| `modules/catalog/catalog.ts` | `supabase/functions/catalog/` + `_shared/catalog.ts` | Public store/menu/quote + seller product/category/recipe management. |
| `modules/scheduling/slots.ts` | `supabase/functions/scheduling/` + SQL RPCs | `generate_slots` & `list_bookable_slots`; atomic `hold_slot` / `release_slot` inside PostgreSQL transaction RPCs. |
| `modules/order/orders.ts`, `state.ts`, `surplus.ts` | `supabase/functions/orders/` + SQL RPCs | `create_order_tx`, `cancel_order_tx`, `buy_surplus_offer_tx`, `transition_order_tx` as single-transaction PL/pgSQL RPCs (preserving `withIdempotency`, `order_items` snapshots, inventory reservation, and `order_status_history`). |
| `modules/payment/gateway.ts`, `payments.ts` | `supabase/functions/payments/` + SQL RPCs | Preserve `PaymentGateway` interface, mock adapter (local dev only, blocked in prod), and Razorpay-ready webhook/reconciliation/refund flow. `record_capture_tx` in PostgreSQL. |
| `modules/pickup/pickup.ts` | `supabase/functions/pickup/` + SQL RPCs | `verify_pickup` and `collect_pickup_tx` (atomic `WHERE redeemed_at IS NULL` + `FOR UPDATE` on order + OTP attempt counter). |
| `modules/inventory/inventory.ts` | `supabase/functions/inventory/` + SQL RPCs | `adjust_stock_tx` and inventory overview/movements queries; append-only `stock_movements` preserved. |
| `modules/reporting/reports.ts` | `supabase/functions/reporting/` | `dailyReport` and `inventoryReport` endpoints. |
| `modules/admin` (in `app.ts`) | `supabase/functions/admin/` | Tenant onboarding, suspend/activate, support access grants, and system health (reading `cron_job_runs`, outbox/webhook/refund counts). |
| `apps/web/*` | Vercel static hosting (`apps/web/`) | Update `apps/web/shared/api.js` base URL (`API_BASE_URL` pointing to Supabase Edge Functions) and replace `connectSocket()` with Supabase Realtime client + polling fallback. |

---

## 5. Database & Security Changes

1. **PostgreSQL Transactional RPCs (No Split Transactions):**
   - `rpc_create_order`: Idempotency check → quote verification → atomic slot hold (`UPDATE time_slots ... WHERE used + n <= max`) → insert `orders`, `order_items`, `order_status_history`, `slot_reservations`, `inventory_reservations`, `stock_movements`, `outbox_events` in one ACID transaction.
   - `rpc_record_payment_capture`: Webhook/payment dedup → update `payments` → confirm order + commit slot + issue pickup credentials (or reallocate/refund if late).
   - `rpc_collect_pickup`: Lock order → verify QR/OTP hash → atomic `redeemed_at` update → transition order to `collected`.
   - `rpc_cancel_order` & `rpc_buy_surplus_offer`: Atomic state transition, capacity/stock release, and refund row creation.
2. **Row Level Security (RLS):**
   - Enable RLS on all 29+ tables.
   - Deny direct `anon` / `authenticated` PostgREST table mutations (all mutations go through Edge Functions using `service_role` after custom RBAC/order-key verification).
   - Add explicit `tenant_id` / `branch_id` / `is_platform_admin` helper policies so even direct SQL/PostgREST queries cannot cross tenant or branch boundaries.
3. **Auth & Secrets:**
   - Keep custom `users` + `sessions` + `memberships` RBAC (preserves phone+password UX, 12h shared-device sessions, and audited `support_access_grants` without weakening security).
   - `SUPABASE_SERVICE_ROLE_KEY`, `CREDENTIAL_PEPPER`, `PAYMENT_WEBHOOK_SECRET`, and future `RAZORPAY_*` keys live exclusively in **Supabase Edge Function Secrets** and **Supabase Vault**.
   - Browser JS receives only `SUPABASE_URL` and `SUPABASE_ANON_KEY` (public) + `API_BASE_URL`.
4. **Payments (Razorpay Deferred):**
   - Production (`NODE_ENV=production` / hosted Supabase) blocks `PAYMENT_GATEWAY=mock`.
   - Production payment creation/webhooks remain disabled (`503 payment_gateway_not_configured`) until you manually configure Razorpay keys and webhook secret.

---

## 6. Testing Strategy

- **Existing PGlite Suite (`npm test`):** Keep running all 33 existing tests against the original backend until the new architecture passes full verification.
- **New Supabase Local Integration Suite:** Using `supabase start` (local PostgreSQL + Deno Edge Functions + Realtime + `pg_cron`), write integration tests covering:
  - Tenant & branch isolation (including RLS verification).
  - Concurrent slot booking & plate-capacity enforcement.
  - Duplicate order requests & `Idempotency-Key` conflict handling.
  - Inventory reservation, consumption, and release.
  - Order state machine transitions & pickup QR/OTP single-use redemption + lockout.
  - No-show detection, surplus resale, and cancellation/refund math.
  - Private Realtime channel authorization & absence of PII/OTPs/QR tokens in event payloads.
  - `pg_cron` job idempotency, advisory-lock overlap protection, and retry safety.
  - Public customer restrictions vs. `owner`/`manager`/`cashier`/`kitchen`/`support` RBAC.

---

## 7. Known Limitations & Tradeoffs

1. **Cron Granularity:** `pg_cron` runs at a minimum interval of **1 minute** (whereas local Node ran `expireHolds` every 15s and `outbox` every 500ms). Realtime Broadcast will be triggered directly by PostgreSQL triggers (instantaneous, eliminating the 500ms outbox poll delay), while hold expiry and no-show jobs will run every 1 minute (acceptable for 5-minute holds and 15-minute grace windows).
2. **Realtime Auth with Custom Sessions:** Because the app uses custom `sessions` instead of Supabase Auth JWTs, private Realtime channels will either use an Edge Function-signed short-lived JWT (`HS256` signed with the project JWT secret for `realtime.messages` RLS) or verified Edge Function channel tokens—to be finalized in Phase 3/6.
3. **Payment Gateway:** Until Razorpay keys are configured, hosted production cannot process real payments; local `supabase start` will continue to support the mock gateway for testing.
4. **Cold Starts:** Supabase Edge Functions may experience occasional cold starts (~100–300ms) on free tiers.

---

## 8. Manual Actions Required From You

See [`MANUAL_ACTIONS.md`](./MANUAL_ACTIONS.md) for the complete step-by-step checklist. Nothing has been modified in your Supabase or Vercel accounts yet.
