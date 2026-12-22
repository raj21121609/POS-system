# Vercel Setup Guide — TRINETRA QuickPick

> **Status:** Prepared for Phase 3 deployment. Not yet verified on live Vercel until deployed.

## 1. Repository Root & `vercel.json`
[vercel.json](./vercel.json) routes all 4 vanilla-JS PWAs from `apps/web/`:
- `/s/:slug`, `/s/:slug/o/:id`, `/pay/:id` → Customer PWA
- `/pos` → Seller POS / Dashboard
- `/kds` → Kitchen Display System (KDS)
- `/admin` → Platform Admin Console
- `/sw.js`, `/manifest.webmanifest`, `/assets/*` → PWA assets & service worker

## 2. Configure Public Browser Config (`apps/web/config.js`)
Update [apps/web/config.js](./apps/web/config.js) (or generate it in a Vercel build step) with **public values only**:
```js
window.__QP_CONFIG__ = {
  API_BASE_URL: 'https://<YOUR-PROJECT-REF>.supabase.co/functions/v1',
  SUPABASE_URL: 'https://<YOUR-PROJECT-REF>.supabase.co',
  SUPABASE_ANON_KEY: '<YOUR-SUPABASE-ANON-KEY>',
};
```
**Security rule:** Never put `SUPABASE_SERVICE_ROLE_KEY`, `REALTIME_JWT_SECRET`, `CREDENTIAL_PEPPER`, or Razorpay secrets in `config.js` or Vercel environment variables.

## 3. Deploy on Vercel
1. Go to `https://vercel.com/new` and import your GitHub repository.
2. If your repo has the nested `trinetra-quickpick/` folder, set **Root Directory** to `trinetra-quickpick`.
3. Set **Framework Preset** to `Other` (no build command required).
4. Deploy and copy your `https://<your-app>.vercel.app` URL.
5. Set `PUBLIC_URL` and `ALLOWED_ORIGINS` in Supabase secrets (`SUPABASE_SETUP.md` Step 3) to match your Vercel URL.
