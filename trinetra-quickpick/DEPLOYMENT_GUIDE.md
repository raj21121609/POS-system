# Deployment Guide — TRINETRA QuickPick (Vercel + Supabase)

> **Important:** Live Supabase + Vercel verification has **not** been run yet. Follow the order below and verify each step before treating the deployment as production-ready.

## Deployment Order

1. **Enable `pg_cron` (`MA-03`):**
   Run `CREATE EXTENSION IF NOT EXISTS pg_cron;` in Supabase Dashboard → SQL Editor.
2. **Push Database Migrations (`SUPABASE_SETUP.md`):**
   Run `supabase db push` and verify all 7 migrations (`20261220000001`–`20261220000007`) and `cron.job` rows exist.
3. **Deploy Edge Functions & Set Secrets (`SUPABASE_SETUP.md`):**
   Set `NODE_ENV=production`, `PUBLIC_URL`, `ALLOWED_ORIGINS`, `CREDENTIAL_PEPPER`, `CRON_SECRET`, `REALTIME_JWT_SECRET`, and `PAYMENT_GATEWAY=disabled`, then deploy all 7 functions (`auth`, `stores`, `orders`, `payments`, `seller`, `admin`, `cron`).
4. **Deploy Frontends on Vercel (`VERCEL_SETUP.md`):**
   Configure public values in `apps/web/config.js` (`API_BASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`) and deploy via Vercel (`vercel.json` handles all 4 PWAs).
5. **Post-Deploy Verification Checklist:**
   - [ ] Customer store (`/s/virar-momos`) loads menu and slots.
   - [ ] Staff login (`/pos`, `/kds`, `/admin`) succeeds and enforces role permissions.
   - [ ] Realtime updates (`branch:<id>`, `order:<id>`) deliver invalidation notifications and fall back to polling when disconnected.
   - [ ] `cron_job_runs` records `succeeded` runs for `expire_holds` and `detect_no_shows`.
   - [ ] Production payments remain disabled until Razorpay is configured (`MA-09`).
