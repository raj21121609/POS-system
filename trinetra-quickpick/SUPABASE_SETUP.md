# Supabase Setup Guide — TRINETRA QuickPick

> **Status:** Prepared for Phase 3 deployment. Not yet verified against your live Supabase project until you run the steps below.

## 1. Prerequisites
- Supabase CLI installed and linked (`MA-01` completed).
- `pg_cron` extension enabled on your Supabase project (`MA-03`):
  ```sql
  CREATE EXTENSION IF NOT EXISTS pg_cron;
  ```

## 2. Push Database Migrations
From `trinetra-quickpick/`:
```powershell
supabase db push
```
This applies migrations `20261220000001` through `20261220000007`:
- All 30 tables, constraints, indexes, and append-only ledger rules (`stock_movements`, `audit_logs`).
- Row Level Security (RLS) and `app.role_has_permission` RBAC.
- Atomic PL/pgSQL RPCs (`app.rpc_create_order`, `app.rpc_collect_pickup`, `app.rpc_cancel_order`, `app.rpc_buy_surplus_offer`, `app.rpc_confirm_order_after_payment`, `app.rpc_adjust_stock`).
- `outbox_realtime_broadcast_trg` trigger for Supabase Realtime Broadcast.
- `pg_cron` schedules (`quickpick-expire-holds` and `quickpick-detect-noshows`).

## 3. Configure Edge Function Secrets
```powershell
npx supabase secrets set `
  NODE_ENV=production `
  PUBLIC_URL=https://<YOUR_VERCEL_DOMAIN> `
  ALLOWED_ORIGINS=https://<YOUR_VERCEL_DOMAIN> `
  CREDENTIAL_PEPPER=<64_CHAR_RANDOM_HEX> `
  CRON_SECRET=<64_CHAR_RANDOM_HEX> `
  REALTIME_JWT_SECRET=<YOUR_PROJECT_JWT_SECRET> `
  PAYMENT_GATEWAY=disabled
```
*(Never commit these values. `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase.)*

## 4. Deploy Edge Functions
```powershell
supabase functions deploy auth --no-verify-jwt
supabase functions deploy stores --no-verify-jwt
supabase functions deploy orders --no-verify-jwt
supabase functions deploy payments --no-verify-jwt
supabase functions deploy seller --no-verify-jwt
supabase functions deploy admin --no-verify-jwt
supabase functions deploy cron --no-verify-jwt
```
*(Note: `--no-verify-jwt` is used because QuickPick uses its own custom `Bearer` session tokens, `X-Order-Key`, and `x-cron-secret` / Razorpay HMAC verification inside each Edge Function.)*

## 5. Verify
- Check `supabase functions list` and `SELECT * FROM cron.job;` in Supabase SQL Editor.
- Verify `GET https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/stores/virar-momos` returns store JSON (after seeding).
