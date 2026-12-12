# Cinemax Admin

Private, phone-friendly web dashboard for the Cinemax app, the Cinemax API
and push notifications. Dark/red Cinemax identity. By Bera Tech.

**Honest-data rule:** nothing on this dashboard is invented. Sections whose
backend does not exist yet (app accounts, premium, analytics reporting) show
empty states that say so, and fill with real numbers the moment the app
starts using the data layer built here.

## What's inside

| Section | What it does | Data today |
|---|---|---|
| Overview | Users, active (7d), premium, revenue, app versions, push subscribers | Live app version from the update manifest; user/revenue numbers are real-but-empty until accounts launch; subscriber count appears once the OneSignal key is set |
| Users | Search, plan filter, grant/revoke premium, ban/unban | Empty state until accounts launch in the app |
| Money | M-Pesa payments, failures, refunds (marks refunded + revokes premium; the M-Pesa reversal itself is manual) | Empty state until accounts + PayHero are live |
| Notifications | Compose push to all / premium / one user with deep link, draft → confirmed send, full history | Fully wired to OneSignal; sending switches on when `ONESIGNAL_REST_API_KEY` is set |
| Content | Feature title, pin drama, hide title; drama catalogue status note | Controls save now; the app obeys them once the app update that reads `/api/app/config` ships |
| App control | Update popup version/message, force-update, maintenance banner | Shows the live GitHub manifest (currently the real source); saved config takes over once the app reads it |
| Health | Live probes: Cinemax API, update manifest, sports stream host, database, uptime | **Real, live now** |
| Analytics | Most watched, top searches, downloads, shares, opens, retention | Empty state until the app reports events to `POST /api/app/event` |
| Growth | Promo codes (create/toggle), referrals, share stats | Promo codes work now; referrals/shares fill in with accounts + event reporting |
| API customers | Cinemax API customers, plans, masked keys, usage today/total | **Real** once `DATABASE_URL` points at the same Neon DB as the Cinemax API (reads `cinemax_api` read-only) |
| System | Crash reports, audit log, admin roles (owner/admin/viewer), CSV export, one-time-code setting | Audit/roles/export work now; crashes fill in once the app posts to `POST /api/app/crash` |

Login is email + password. A one-time-code (authenticator app) step is built
and ready in **System → Your one-time code**, but it is **not forced** — turn
it on when you want it. Enabling requires your password plus a valid code, so
you cannot lock yourself out halfway.

## The accounts data layer (built here, app side still to ship)

So the dashboard has real tables from day one, this repo includes the app
accounts/premium/payments backend in an isolated `cinemax_admin` schema on
the same Neon database (same pattern as `cinemax_api`):

- `POST /api/app/register`, `POST /api/app/login` — app accounts (banned
  accounts are refused; app version/platform recorded for the Overview).
- `POST /api/app/payments/initiate` — records a pending premium payment and,
  when PayHero env vars are set, sends the M-Pesa STK prompt.
  `POST /api/app/payments/callback` — PayHero result; success grants 30 days
  premium automatically.
- `GET /api/app/config` — public config the app will read: update popup,
  maintenance banner, featured titles, pinned dramas, hidden title IDs.
- `POST /api/app/event`, `POST /api/app/crash` — analytics + crash ingestion.

The app does not call these yet. Wiring accounts into the Cinemax app is the
next app update; the dashboard side is done.

## Deploy to Vercel (Bera's steps)

1. Vercel → **Add New → Project** → import `bera-tech-ai/cinemax-admin`.
   Framework preset: **Other**. Build command and rewrites are already in
   `vercel.json` — change nothing.
2. Before (or right after) the first deploy, set these in
   **Settings → Environment Variables** — you type the values yourself,
   they never go through chat:
   - `ADMIN_EMAIL` — your admin email (e.g. `beratech00@gmail.com`)
   - `ADMIN_PASSWORD` — **a password you choose yourself**. This is your
     dashboard login. Changing it later = change this env var + redeploy.
   - `DATABASE_URL` — the same Neon connection string the Cinemax API uses.
     The dashboard creates its own `cinemax_admin` schema and never touches
     `cinemax_api` data (read-only for the API customers page).
   - `SESSION_SECRET` — any long random string (recommended).
   - `ONESIGNAL_REST_API_KEY` — from OneSignal → Cinemax app → Settings →
     Keys & IDs. Until this is set, notifications draft but do not send.
   - Later, when accounts launch: `PAYHERO_USERNAME`, `PAYHERO_PASSWORD`,
     `PAYHERO_CHANNEL_ID`, and `PUBLIC_URL` (this dashboard's own URL).
3. Deploy, open the URL, sign in with the email + password from step 2.
4. Optional: System → Your one-time code → set up an authenticator code.

The repo is public (BeraHost rule), but the dashboard itself is private:
every page and API route needs the admin login, API keys are always masked,
and no secret lives in the code.

## Run locally

```bash
npm install
cp .env.example .env   # fill in ADMIN_EMAIL / ADMIN_PASSWORD at minimum
npm run dev            # builds, then serves on http://localhost:3100
npm test               # TypeScript build + 16 tests (memory mode, no DB needed)
```

Without `DATABASE_URL` the dashboard runs in memory mode: everything works,
data resets on restart, and the UI says the database is not connected. That
is deliberate — it builds and tests anywhere before secrets are pasted in.

## Tech

TypeScript + Express + `pg`, static phone-friendly frontend, no build step
for the UI. Two store implementations behind one interface: Postgres
(`cinemax_admin` schema) and in-memory fallback. Sessions are HMAC-signed
HttpOnly cookies; passwords are scrypt-hashed; one-time codes are RFC 6238
TOTP.

## Settings inside the dashboard (2026-12-12)

OneSignal REST API key, PayHero credentials, webhook URL and other runtime
config are set in the dashboard's **Settings** section — encrypted
(AES-256-GCM, key derived from `SESSION_SECRET`) in the database, masked in
the UI, effective immediately with no redeploy. Env vars remain as fallback;
a dashboard-saved value wins. Admin email/password stay in env.

New sections: Devices (live OneSignal phone list: model, country, subscribed
state, last active, app version + regions breakdown), Live now, Moderation,
Automation (rules create ready-to-send drafts, never auto-send), Experiments /
feature flags, Support inbox + FAQ editor, Fraud signals, Developer
(changelog + webhook test), Collections with scheduling in Content.
Collections, flags, changelog and FAQ are published to the app via
`GET /api/app/config`. App ingestion ready: `POST /api/app/support`,
`/api/app/report`, `/api/app/referral`, `/api/app/event`, `/api/app/crash`.
