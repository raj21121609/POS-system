# TRINETRA QuickPick — Manual Actions Checklist

This file tracks every action that **you** must perform outside this repository (Supabase Dashboard, Vercel Dashboard, CLI logins, secrets, or Razorpay setup).
Nothing here is assumed or invented.

Status legend:
- `NOT STARTED` — Upcoming action for a later phase.
- `WAITING FOR ME` — Required before or during the current/next step.
- `COMPLETED AND VERIFIED` — Confirmed working.

---

## PART A — REQUIRED NOW (Current Development & Database Operations)

### MA-01: Supabase CLI Authentication & Project Linking
- **Status:** `COMPLETED AND VERIFIED`
- **Where:** Local terminal (`supabase login` + `supabase link`)
- **Notes:** Confirmed complete by you.

### MA-02: Verify Local Docker Desktop (Only if running `supabase start` locally)
- **Status:** `WAITING FOR ME` *(optional for SQL-only PGlite tests; required for local Edge Function + Realtime integration tests in Phase 3)*
- **Where:** Local machine
- **Exact Steps:**
  1. Ensure Docker Desktop is running if you plan to run `supabase start` locally.
  2. Verify with:
     ```powershell
     docker --version
     supabase --version
     ```
- **Verification:** Both commands print version numbers without error.

### MA-03: Enable Required PostgreSQL Extension on Hosted Supabase (`pg_cron` only)
- **Status:** `COMPLETED AND VERIFIED` *(confirmed enabled by user before `db push`)*
- **Where:** Supabase Dashboard → **Database → Extensions** (or SQL Editor)
- **Exact SQL:**
  ```sql
  CREATE EXTENSION IF NOT EXISTS pg_cron;
  ```
- **Verification:**
  ```sql
  SELECT extname FROM pg_extension WHERE extname = 'pg_cron';
  ```
  Returns `pg_cron`.
  *(Note: `pg_net` is NOT required right now because `quickpick-expire-holds` and `quickpick-detect-noshows` run directly in PostgreSQL. `pg_net` is only needed later if you enable Razorpay in `MA-09`.)*

---

## PART B — REQUIRED LATER (After Edge Functions & Scheduled Jobs Are Implemented)

### MA-04: Copy Public & Server Supabase Credentials
- **Status:** `NOT STARTED`
- **Where:** Supabase Dashboard → **Project Settings → API**
- **Values to Copy & Env Var Names:**
  - **Project URL** → `SUPABASE_URL` (backend) and `PUBLIC_SUPABASE_URL` (Vercel frontend)
  - **`anon` public key** → `SUPABASE_ANON_KEY` (backend) and `PUBLIC_SUPABASE_ANON_KEY` (Vercel frontend)
  - **`service_role` secret key** → `SUPABASE_SERVICE_ROLE_KEY` (**Supabase Edge Functions ONLY — never in Vercel/frontend**)
  - **JWT Secret** → `REALTIME_JWT_SECRET` (**Supabase Edge Functions ONLY** — used to sign private Realtime channel tokens; do not use the reserved `SUPABASE_JWT_SECRET` name)
- **Verification:** Values are stored securely in your password manager / `.env.local` (not committed to Git).

### MA-05: Configure Supabase Edge Function Secrets
- **Status:** `WAITING FOR ME` *(Edge Functions are now implemented; set these before deploying)*
- **Where:** Local terminal (linked to your Supabase project)
- **Exact Commands:**
  ```powershell
  npx supabase secrets set `
    NODE_ENV=production `
    PUBLIC_URL=https://<YOUR_VERCEL_DOMAIN> `
    ALLOWED_ORIGINS=https://<YOUR_VERCEL_DOMAIN> `
    CREDENTIAL_PEPPER=<GENERATE_64_CHAR_RANDOM_HEX> `
    CRON_SECRET=<GENERATE_64_CHAR_RANDOM_HEX> `
    REALTIME_JWT_SECRET=<YOUR_PROJECT_JWT_SECRET> `
    PAYMENT_GATEWAY=disabled
  ```
  *(Note: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are automatically injected by Supabase into Edge Functions.)*
- **Verification:** `supabase secrets list` lists the configured secret names.

### MA-06: Optional Cron HTTP Secret (Only Needed Later for Razorpay)
- **Status:** `NOT STARTED` *(Deferred with Razorpay; not required for current pure-SQL `pg_cron` jobs)*
- **Notes:** `CRON_SECRET` is only used by `functions/v1/cron/reconcile` and `functions/v1/cron/refunds` once Razorpay is configured in `MA-09`.

### MA-07: Push Database Migrations & Deploy Edge Functions
- **Status:** `WAITING FOR ME` *(Database migrations `001`–`007` pushed cleanly to `Pos-system`; Edge Functions deployment pending `MA-05`)*
- **Where:** Local terminal
- **Exact Commands:**
  - Database push: `npx supabase db push --remote --yes` (**Done**)
  - Edge Functions deploy (run after `MA-05` secrets are set):
    ```powershell
    npx supabase functions deploy auth --no-verify-jwt
    npx supabase functions deploy stores --no-verify-jwt
    npx supabase functions deploy orders --no-verify-jwt
    npx supabase functions deploy payments --no-verify-jwt
    npx supabase functions deploy seller --no-verify-jwt
    npx supabase functions deploy admin --no-verify-jwt
    npx supabase functions deploy cron --no-verify-jwt
    ```
- **Verification:** All tables, RLS policies, RPCs, and Edge Functions appear healthy in Supabase Dashboard.

### MA-08: Deploy Frontends on Vercel
- **Status:** `NOT STARTED` *(Phase 3)*
- **Where:** Vercel Dashboard (`https://vercel.com/new`)
- **Exact Steps:**
  1. Connect your GitHub repository.
  2. Set **Framework Preset** to `Other` and configure the public config (`PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`, `PUBLIC_API_BASE_URL`).
  3. Never add `SUPABASE_SERVICE_ROLE_KEY` or `CREDENTIAL_PEPPER` to Vercel.
- **Verification:** `/s/virar-momos`, `/pos`, `/kds`, and `/admin` load and connect to Supabase Edge Functions & Realtime.

### MA-09: Configure Razorpay (Deferred — Future Production Payments)
- **Status:** `NOT STARTED` *(Deferred per your instructions; production payments stay disabled)*
- **Where:** Razorpay Dashboard + Supabase Dashboard + Terminal (`supabase secrets set`)
- **Exact Steps:**
  1. Enable `pg_net` in Supabase Dashboard → **Database → Extensions** (`CREATE EXTENSION IF NOT EXISTS pg_net;`) if you want `pg_cron` to call `functions/v1/cron/reconcile` and `functions/v1/cron/refunds` over HTTP.
  2. Obtain `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` from Razorpay Dashboard.
  3. Configure Razorpay Webhook URL: `https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/payments/webhook` for `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, `refund.failed`.
  4. Set secrets:
     ```powershell
     supabase secrets set `
       PAYMENT_GATEWAY=razorpay `
       RAZORPAY_KEY_ID=rzp_... `
       RAZORPAY_KEY_SECRET=... `
       PAYMENT_WEBHOOK_SECRET=...
     ```
- **Verification:** Test payment + webhook delivery confirms order status transitions to `confirmed`.
