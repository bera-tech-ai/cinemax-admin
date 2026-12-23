"use strict";
import { NextFunction, Request, Response, Router } from "express";
import {
  hashPassword,
  newTotpSecret,
  signOtpChallenge,
  signSession,
  totpAuthUrl,
  verifyOtpChallenge,
  verifyPassword,
  verifySession,
  verifyTotp,
} from "./auth";
import { config, hasAdminLogin, hasDatabase } from "./config";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { getSetting, getSettings, listSettingStates, saveSetting } from "./settings";
import { fetchManifest, runHealthChecks } from "./health";
import { listDevices, sendPush, subscriberStats } from "./onesignal";
import { Store, publicAppUser } from "./store";

const COOKIE = "cinemax_admin_session";
const startedAt = Date.now();

interface AuthedRequest extends Request {
  admin?: { email: string; role: string };
}

function readCookie(req: Request, name: string): string {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function setSessionCookie(res: Response, token: string): void {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${7 * 24 * 3600}; SameSite=Lax`
  );
}

function csvEscape(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(headers: string[], rows: Record<string, unknown>[]): string {
  const lines = [headers.join(",")];
  for (const row of rows) lines.push(headers.map((h) => csvEscape(row[h])).join(","));
  return lines.join("\n") + "\n";
}

export function buildRouter(store: Store): Router {
  const router = Router();

  const requireAdmin = (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const session = verifySession(readCookie(req, COOKIE));
    if (!session) {
      res.status(401).json({ error: "Not signed in" });
      return;
    }
    req.admin = { email: session.email, role: session.role };
    next();
  };

  // Viewers can look, not touch.
  const requireWriter = (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (req.admin?.role === "viewer") {
      res.status(403).json({ error: "Viewer role is read-only" });
      return;
    }
    next();
  };

  const requireOwner = (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (req.admin?.role !== "owner") {
      res.status(403).json({ error: "Owner only" });
      return;
    }
    next();
  };

  const wrap =
    (fn: (req: AuthedRequest, res: Response) => Promise<void>) =>
    (req: AuthedRequest, res: Response): void => {
      fn(req, res).catch((err) => {
        console.error(err);
        if (!res.headersSent) res.status(500).json({ error: "Server error" });
      });
    };

  // Effective runtime config: dashboard Settings win, env is fallback.
  const onesignalCreds = async () => {
    const v = await getSettings(store, ["ONESIGNAL_APP_ID", "ONESIGNAL_REST_API_KEY"]);
    return { appId: v.ONESIGNAL_APP_ID, restApiKey: v.ONESIGNAL_REST_API_KEY };
  };
  const payheroCreds = async () => {
    const v = await getSettings(store, ["PAYHERO_USERNAME", "PAYHERO_PASSWORD", "PAYHERO_CHANNEL_ID", "PUBLIC_URL"]);
    return { username: v.PAYHERO_USERNAME, password: v.PAYHERO_PASSWORD,
      channelId: v.PAYHERO_CHANNEL_ID, publicUrl: v.PUBLIC_URL.replace(/\/$/, ""),
      configured: Boolean(v.PAYHERO_USERNAME && v.PAYHERO_PASSWORD && v.PAYHERO_CHANNEL_ID) };
  };

  // Generic JSON lists stored in app_config (collections, rules, flags,
  // support tickets, reports, changelog, FAQ, referrals). Real persistence,
  // honest empty states until the app feeds them.
  type Item = Record<string, unknown> & { id: string; createdAt: string };
  const getList = async (key: string): Promise<Item[]> => {
    const saved = await store.getConfig(key).catch(() => null);
    const items = saved?.items;
    return Array.isArray(items) ? (items as Item[]) : [];
  };
  const saveList = async (key: string, items: Item[], actor: string): Promise<void> => {
    await store.setConfig(key, { items: items.slice(0, 500) }, actor);
  };
  const fireWebhook = async (event: string, data: Record<string, unknown>): Promise<void> => {
    const url = await getSetting(store, "WEBHOOK_URL").catch(() => "");
    if (!url) return;
    await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, at: new Date().toISOString(), data }),
      signal: AbortSignal.timeout(8000) }).catch(() => undefined);
  };

  // Public build marker: which commit is actually live. Lets us prove
  // a deploy landed before asking Bera to retry anything.
  router.get("/version", (_req, res) => {
    res.json({
      commit: process.env.VERCEL_GIT_COMMIT_SHA || null,
      ref: process.env.VERCEL_GIT_COMMIT_REF || null,
      env: process.env.VERCEL_ENV || null,
    });
  });

  // ---------------- Auth ----------------
  router.get("/auth/status", wrap(async (_req, res) => {
    const [creds, payhero] = await Promise.all([onesignalCreds(), payheroCreds()]);
    res.json({
      loginConfigured: hasAdminLogin,
      databaseConnected: hasDatabase,
      store: store.kind,
      onesignalConfigured: Boolean(creds.restApiKey),
      payheroConfigured: payhero.configured,
    });
  }));

  router.post(
    "/auth/login",
    wrap(async (req, res) => {
      if (!hasAdminLogin) {
        res.status(503).json({
          error:
            "Admin login is not configured yet. Set ADMIN_EMAIL and ADMIN_PASSWORD in the environment (see README), then redeploy.",
        });
        return;
      }
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      const admin = await store.getAdminByEmail(email);
      if (!admin || !verifyPassword(password, admin.passwordHash)) {
        res.status(401).json({ error: "Wrong email or password" });
        return;
      }
      if (admin.otpEnabled && admin.otpSecret) {
        res.json({ otpRequired: true, challenge: signOtpChallenge(admin.email) });
        return;
      }
      setSessionCookie(res, signSession(admin.email, admin.role));
      await store.audit(admin.email, "login", "Signed in");
      res.json({ ok: true, email: admin.email, role: admin.role });
    })
  );

  router.post(
    "/auth/otp",
    wrap(async (req, res) => {
      const email = verifyOtpChallenge(String(req.body?.challenge || ""));
      if (!email) {
        res.status(401).json({ error: "Code step expired — sign in again" });
        return;
      }
      const admin = await store.getAdminByEmail(email);
      if (!admin || !admin.otpSecret || !verifyTotp(admin.otpSecret, String(req.body?.code || ""))) {
        res.status(401).json({ error: "Wrong one-time code" });
        return;
      }
      setSessionCookie(res, signSession(admin.email, admin.role));
      await store.audit(admin.email, "login", "Signed in with one-time code");
      res.json({ ok: true, email: admin.email, role: admin.role });
    })
  );

  router.post("/auth/logout", (_req, res) => {
    res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
    res.json({ ok: true });
  });

  router.get("/auth/me", requireAdmin, (req: AuthedRequest, res) => {
    res.json({ email: req.admin?.email, role: req.admin?.role });
  });

  // One-time-code enrolment: ready to use, never forced. Enabling requires
  // the current password AND a valid code from the new secret, so Bera can
  // never lock himself out by half-enrolling.
  router.post(
    "/auth/otp/setup",
    requireAdmin,
    wrap(async (req, res) => {
      const admin = await store.getAdminByEmail(req.admin!.email);
      if (!admin || !verifyPassword(String(req.body?.password || ""), admin.passwordHash)) {
        res.status(401).json({ error: "Enter your current password to set up one-time codes" });
        return;
      }
      const secret = newTotpSecret();
      await store.setAdminOtp(admin.email, secret, false);
      res.json({ secret, otpauthUrl: totpAuthUrl(admin.email, secret) });
    })
  );

  router.post(
    "/auth/otp/enable",
    requireAdmin,
    wrap(async (req, res) => {
      const admin = await store.getAdminByEmail(req.admin!.email);
      if (!admin || !admin.otpSecret) {
        res.status(400).json({ error: "Start setup first" });
        return;
      }
      if (!verifyTotp(admin.otpSecret, String(req.body?.code || ""))) {
        res.status(401).json({ error: "That code does not match — check your authenticator app and try again" });
        return;
      }
      await store.setAdminOtp(admin.email, admin.otpSecret, true);
      await store.audit(admin.email, "otp_enable", "One-time codes turned on");
      res.json({ ok: true });
    })
  );

  router.post(
    "/auth/otp/disable",
    requireAdmin,
    wrap(async (req, res) => {
      const admin = await store.getAdminByEmail(req.admin!.email);
      if (!admin || !verifyPassword(String(req.body?.password || ""), admin.passwordHash)) {
        res.status(401).json({ error: "Enter your current password to turn off one-time codes" });
        return;
      }
      await store.setAdminOtp(admin.email, null, false);
      await store.audit(admin.email, "otp_disable", "One-time codes turned off");
      res.json({ ok: true });
    })
  );


  // Push counts as unique phones (duplicate OneSignal records for one
  // phone merged), falling back to OneSignal's raw app counters only if
  // the device list cannot be read.
  async function pushCounts(creds: { appId: string; restApiKey: string }) {
    if (!creds.restApiKey) return { configured: false as const };
    const devices = await listDevices(creds);
    if (devices.configured && !devices.error) {
      return {
        configured: true as const,
        players: devices.records,
        messageablePlayers: devices.subscribed,
        uniquePhones: devices.total,
        records: devices.records,
        duplicatesMerged: devices.duplicatesMerged,
      };
    }
    const raw = await subscriberStats(creds);
    return raw.configured
      ? { ...raw, uniquePhones: raw.players, records: raw.players, duplicatesMerged: 0 }
      : raw;
  }

  // ---------------- Overview ----------------
  router.get(
    "/overview",
    requireAdmin,
    wrap(async (_req, res) => {
      const creds = await onesignalCreds();
      const [stats, subscribers, manifest] = await Promise.all([
        store.overview(),
        pushCounts(creds),
        fetchManifest(),
      ]);
      res.json({
        stats,
        accountsLaunched: stats.totalUsers > 0,
        subscribers,
        onesignalAppId: creds.appId,
        onesignalConfigured: Boolean(creds.restApiKey),
        liveAppVersion: manifest.manifest?.version || null,
        databaseConnected: hasDatabase,
      });
    })
  );

  // ---------------- Users ----------------
  router.get(
    "/users",
    requireAdmin,
    wrap(async (req, res) => {
      const users = await store.listAppUsers(String(req.query.q || ""), String(req.query.plan || ""));
      res.json({ users: users.map(publicAppUser) });
    })
  );

  router.post(
    "/users/:id/premium",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const days = Math.max(1, Math.min(3650, Number(req.body?.days || 30)));
      const user = await store.grantPremium(req.params.id, days);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      await store.audit(req.admin!.email, "grant_premium", `${user.email} +${days} days`);
      res.json({ user: publicAppUser(user) });
    })
  );

  router.post(
    "/users/:id/revoke-premium",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const user = await store.revokePremium(req.params.id);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      await store.audit(req.admin!.email, "revoke_premium", user.email);
      res.json({ user: publicAppUser(user) });
    })
  );

  router.post(
    "/users/:id/ban",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const banned = Boolean(req.body?.banned);
      const user = await store.setBanned(req.params.id, banned);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      await store.audit(req.admin!.email, banned ? "ban_user" : "unban_user", user.email);
      res.json({ user: publicAppUser(user) });
    })
  );

  // ---------------- Money ----------------
  router.get(
    "/money",
    requireAdmin,
    wrap(async (req, res) => {
      const payments = await store.listPayments(String(req.query.status || ""));
      const all = await store.listPayments("");
      const payhero = await payheroCreds();
      const users = await store.listAppUsers("", "");
      res.json({
        payments,
        totals: {
          revenueKes: all.filter((p) => p.status === "success").reduce((s, p) => s + p.amount, 0),
          success: all.filter((p) => p.status === "success").length,
          failed: all.filter((p) => p.status === "failed").length,
          pending: all.filter((p) => p.status === "pending").length,
          refunded: all.filter((p) => p.status === "refunded").length,
        },
        payheroConfigured: payhero.configured,
        revenueByPlan: Object.entries(all.filter((p) => p.status === "success")
          .reduce<Record<string, number>>((m, p) => { m[p.plan] = (m[p.plan] || 0) + p.amount; return m; }, {}))
          .map(([plan, revenueKes]) => ({ plan, revenueKes })),
        premiumExpiring: users.filter((u) => u.plan === "premium" && u.premiumUntil &&
          new Date(u.premiumUntil).getTime() > Date.now() &&
          new Date(u.premiumUntil).getTime() < Date.now() + 7 * 864e5)
          .map((u) => ({ email: u.email, premiumUntil: u.premiumUntil })),
      });
    })
  );

  router.post(
    "/money/:id/refund",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const payment = await store.getPayment(req.params.id);
      if (!payment) {
        res.status(404).json({ error: "Payment not found" });
        return;
      }
      if (payment.status !== "success") {
        res.status(400).json({ error: `Only a successful payment can be refunded (this one is ${payment.status})` });
        return;
      }
      const updated = await store.setPaymentStatus(payment.id, "refunded");
      await store.revokePremium(payment.userId);
      await store.audit(
        req.admin!.email,
        "refund",
        `${payment.userEmail} KES ${payment.amount} (record marked refunded, premium revoked — send the M-Pesa reversal manually)`
      );
      res.json({
        payment: updated,
        note: "Marked refunded and premium revoked. The actual M-Pesa reversal still has to be sent manually — PayHero has no auto-refund here.",
      });
    })
  );

  // ---------------- Notifications ----------------
  router.get(
    "/notifications",
    requireAdmin,
    wrap(async (_req, res) => {
      const creds = await onesignalCreds();
      const [history, subscribers] = await Promise.all([store.listNotifications(), pushCounts(creds)]);
      res.json({ history, subscribers, onesignalConfigured: Boolean(creds.restApiKey), onesignalAppId: creds.appId });
    })
  );

  router.post(
    "/notifications",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const title = String(req.body?.title || "").trim();
      const body = String(req.body?.body || "").trim();
      const audience = ["all", "premium", "user"].includes(String(req.body?.audience))
        ? String(req.body.audience)
        : "all";
      if (!title || !body) {
        res.status(400).json({ error: "Title and message are both needed" });
        return;
      }
      const record = await store.createNotification({
        title,
        body,
        audience,
        targetUserId: audience === "user" ? String(req.body?.targetUserId || "") || null : null,
        deepLink: String(req.body?.deepLink || "").trim() || null,
        createdBy: req.admin!.email,
      });
      await store.audit(req.admin!.email, "notification_draft", `${audience}: ${title}`);
      res.json({ notification: record });
    })
  );

  router.post(
    "/notifications/:id/send",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const record = await store.getNotification(req.params.id);
      if (!record) {
        res.status(404).json({ error: "Notification not found" });
        return;
      }
      if (record.status === "sent") {
        res.status(400).json({ error: "Already sent — create a new one to send again" });
        return;
      }
      const result = await sendPush(await onesignalCreds(), {
        title: record.title,
        body: record.body,
        audience: record.audience,
        targetUserId: record.targetUserId,
        deepLink: record.deepLink,
      });
      await store.markNotification(
        record.id,
        result.ok ? "sent" : "failed",
        result.onesignalId,
        result.error
      );
      await store.audit(
        req.admin!.email,
        result.ok ? "notification_sent" : "notification_failed",
        `${record.audience}: ${record.title}${result.error ? ` — ${result.error}` : ""}`
      );
      if (!result.ok) {
        res.status(result.notConfigured ? 503 : 502).json({ error: result.error, notConfigured: Boolean(result.notConfigured) });
        return;
      }
      res.json({ ok: true, onesignalId: result.onesignalId });
    })
  );

  // ---------------- Content ----------------
  router.get(
    "/content",
    requireAdmin,
    wrap(async (_req, res) => {
      const [controls, manifest] = await Promise.all([store.listContentControls(), fetchManifest()]);
      res.json({
        controls,
        dramaCatalogue: {
          note:
            "Drama catalogue is phone-direct in the app (server feed is capped at 10 series). Controls below are stored here and take effect once the app reads them — that app update is still to ship.",
          liveAppVersion: manifest.manifest?.version || null,
        },
      });
    })
  );

  router.post(
    "/content",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const kind = String(req.body?.kind || "");
      if (!["feature", "pin_drama", "hide", "kids_hide", "age_gate"].includes(kind)) {
        res.status(400).json({ error: "Kind must be feature, pin_drama, hide, kids_hide or age_gate" });
        return;
      }
      const titleId = String(req.body?.titleId || "").trim();
      const titleName = String(req.body?.titleName || "").trim();
      if (!titleId) {
        res.status(400).json({ error: "Title ID is needed" });
        return;
      }
      const control = await store.upsertContentControl(kind, titleId, titleName, String(req.body?.note || "").trim() || null);
      await store.audit(req.admin!.email, `content_${kind}`, `${titleName || titleId} (${titleId})`);
      res.json({ control });
    })
  );

  router.delete(
    "/content/:id",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const removed = await store.deleteContentControl(req.params.id);
      if (!removed) {
        res.status(404).json({ error: "Control not found" });
        return;
      }
      await store.audit(req.admin!.email, "content_remove", req.params.id);
      res.json({ ok: true });
    })
  );

  // ---------------- App control ----------------
  // Festive (Christmas) theme defaults ON at medium so the decoration shows
  // as soon as the app update that reads it ships; Bera toggles it off here.
  const FESTIVE_INTENSITIES = ["light", "medium", "full"] as const;
  type FestiveIntensity = (typeof FESTIVE_INTENSITIES)[number];
  const normalizeFestiveTheme = (raw: unknown): { enabled: boolean; intensity: FestiveIntensity } => {
    const r = (raw || {}) as Record<string, unknown>;
    return {
      enabled: typeof r.enabled === "boolean" ? r.enabled : true,
      intensity: FESTIVE_INTENSITIES.includes(r.intensity as FestiveIntensity)
        ? (r.intensity as FestiveIntensity) : "medium",
    };
  };
  // Merge a saved app_control over the defaults so records saved before a
  // field existed (e.g. festiveTheme) still publish that field's default.
  const normalizeAppControl = (saved: unknown) => {
    const r = (saved || {}) as Record<string, Record<string, unknown>>;
    return {
      updatePopup: {
        enabled: Boolean(r.updatePopup?.enabled),
        version: String(r.updatePopup?.version || ""),
        message: String(r.updatePopup?.message || ""),
        forceUpdate: Boolean(r.updatePopup?.forceUpdate),
      },
      maintenance: {
        enabled: Boolean(r.maintenance?.enabled),
        message: String(r.maintenance?.message || ""),
      },
      festiveTheme: normalizeFestiveTheme(r.festiveTheme),
    };
  };

  router.get(
    "/app-control",
    requireAdmin,
    wrap(async (_req, res) => {
      const [saved, manifest] = await Promise.all([store.getConfig("app_control"), fetchManifest()]);
      res.json({
        config: normalizeAppControl(saved),
        liveManifest: manifest.manifest,
        manifestUrl: config.updateManifestUrl,
        note:
          "The live update popup still reads cinemax-update.json on GitHub. Saving here stores the next popup/banner in the database; the app starts obeying it once the app update that reads this config ships.",
      });
    })
  );

  router.put(
    "/app-control",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const incoming = (req.body || {}) as Record<string, Record<string, unknown>>;
      // A save that omits festiveTheme (older client) keeps the saved/default
      // value instead of silently turning the decoration off.
      const previous = normalizeAppControl(await store.getConfig("app_control"));
      const value = {
        updatePopup: {
          enabled: Boolean(incoming.updatePopup?.enabled),
          version: String(incoming.updatePopup?.version || ""),
          message: String(incoming.updatePopup?.message || ""),
          forceUpdate: Boolean(incoming.updatePopup?.forceUpdate),
        },
        maintenance: {
          enabled: Boolean(incoming.maintenance?.enabled),
          message: String(incoming.maintenance?.message || ""),
        },
        festiveTheme: incoming.festiveTheme
          ? normalizeFestiveTheme(incoming.festiveTheme)
          : previous.festiveTheme,
      };
      await store.setConfig("app_control", value, req.admin!.email);
      await store.audit(req.admin!.email, "app_control", JSON.stringify(value));
      await store.audit(req.admin!.email, "festive_theme",
        `enabled=${value.festiveTheme.enabled} intensity=${value.festiveTheme.intensity}`);
      res.json({ config: value });
    })
  );

  // Public read for the app (no secrets in here): update popup, maintenance
  // and festiveTheme { enabled, intensity: "light"|"medium"|"full" }.
  router.get(
    "/app/config",
    wrap(async (_req, res) => {
      const saved = await store.getConfig("app_control");
      const controls = await store.listContentControls();
      const [collections, flags, changelog, faq, supportEmail] = await Promise.all([
        getList("collections"), getList("feature_flags"), getList("changelog"),
        getList("faq"), getSetting(store, "SUPPORT_EMAIL")]);
      const now = Date.now();
      res.json({
        ...normalizeAppControl(saved),
        featured: controls.filter((c) => c.kind === "feature" && c.active),
        pinnedDramas: controls.filter((c) => c.kind === "pin_drama" && c.active),
        hiddenTitleIds: controls.filter((c) => c.kind === "hide" && c.active).map((c) => c.titleId),
        collections: collections.filter((c) => c.active !== false &&
          (!c.startsAt || new Date(String(c.startsAt)).getTime() <= now) &&
          (!c.endsAt || new Date(String(c.endsAt)).getTime() >= now)),
        featureFlags: Object.fromEntries(flags.filter((f) => f.active !== false)
          .map((f) => [String(f.key), { enabled: Boolean(f.enabled), rolloutPercent: Number(f.rolloutPercent ?? 100) }])),
        changelog, faq, supportEmail: supportEmail || null,
      });
    })
  );


  // Internal only: cinemax-app server fetches the Bera API key Bera set in
  // Settings. Guarded by CINEMAX_INTERNAL_SECRET; never in public config.
  router.get(
    "/internal/bera-api-key",
    wrap(async (req, res) => {
      const expected = config.internalSecret;
      const given = String(req.headers["x-internal-secret"] || "");
      const ok = Boolean(expected) && given.length === expected.length &&
        timingSafeEqual(Buffer.from(given), Buffer.from(expected));
      if (!ok) { res.status(401).json({ error: "unauthorized" }); return; }
      const key = await getSetting(store, "BERA_API_KEY");
      if (!key) { res.status(503).json({ error: "bera_api_key_not_set" }); return; }
      res.setHeader("Cache-Control", "no-store");
      res.json({ key });
    })
  );

  // ---------------- Health ----------------
  router.get(
    "/health",
    requireAdmin,
    wrap(async (_req, res) => {
      const checks = await runHealthChecks();
      res.json({
        checks,
        database: { connected: hasDatabase, store: store.kind },
        dashboardUptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        onesignalConfigured: Boolean((await onesignalCreds()).restApiKey),
        payheroConfigured: (await payheroCreds()).configured,
      });
    })
  );

  // ---------------- Analytics ----------------
  router.get(
    "/analytics",
    requireAdmin,
    wrap(async (_req, res) => {
      const summary = await store.analytics();
      const stats = await store.overview();
      res.json({
        summary,
        retentionNote:
          summary.totalEvents === 0
            ? "No analytics events yet — the app does not report watches/searches/downloads yet. The ingestion endpoint (POST /api/app/event) is ready for that app update."
            : null,
        activeUsers7d: stats.activeUsers7d,
        totalUsers: stats.totalUsers,
      });
    })
  );

  // ---------------- Growth ----------------
  router.get(
    "/growth",
    requireAdmin,
    wrap(async (_req, res) => {
      const [promos, counts, referrals, summary] = await Promise.all([
        store.listPromos(), store.growthCounts(), getList("referrals"), store.analytics()]);
      res.json({ promos, counts: { ...counts, referrals: counts.referrals + referrals.length },
        referrals, topShared: summary.topShared });
    })
  );

  router.post(
    "/growth/promos",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      const code = String(req.body?.code || "").trim().toUpperCase();
      const percentOff = Number(req.body?.percentOff || 0);
      if (!/^[A-Z0-9_-]{3,32}$/.test(code)) {
        res.status(400).json({ error: "Code must be 3–32 letters/numbers" });
        return;
      }
      if (!(percentOff >= 1 && percentOff <= 100)) {
        res.status(400).json({ error: "Percent off must be 1–100" });
        return;
      }
      try {
        const promo = await store.createPromo(
          code,
          percentOff,
          req.body?.maxUses ? Number(req.body.maxUses) : null,
          req.body?.expiresAt ? String(req.body.expiresAt) : null
        );
        await store.audit(req.admin!.email, "promo_create", `${code} ${percentOff}% off`);
        res.json({ promo });
      } catch (err) {
        if ((err as Error).message === "code_taken") {
          res.status(409).json({ error: "That code already exists" });
          return;
        }
        throw err;
      }
    })
  );

  router.post(
    "/growth/promos/:id/active",
    requireAdmin,
    requireWriter,
    wrap(async (req, res) => {
      await store.setPromoActive(req.params.id, Boolean(req.body?.active));
      await store.audit(req.admin!.email, "promo_toggle", `${req.params.id} active=${Boolean(req.body?.active)}`);
      res.json({ ok: true });
    })
  );

  // ---------------- Cinemax API customers ----------------
  router.get(
    "/api-customers",
    requireAdmin,
    wrap(async (_req, res) => {
      const customers = await store.apiCustomers();
      res.json({
        customers,
        note:
          customers === null
            ? "Connect DATABASE_URL (the same Neon database as the Cinemax API) and real API customers, plans and usage appear here. Keys are always masked."
            : null,
        apiUrl: config.cinemaxApiUrl,
      });
    })
  );

  // ---------------- System ----------------
  router.get(
    "/system",
    requireAdmin,
    wrap(async (_req, res) => {
      const [crashes, audit, admins] = await Promise.all([
        store.listCrashes(),
        store.listAudit(),
        store.listAdmins(),
      ]);
      res.json({
        crashes,
        audit,
        admins: admins.map((a) => ({
          email: a.email, role: a.role, otpEnabled: a.otpEnabled, createdAt: a.createdAt,
        })),
      });
    })
  );

  router.post(
    "/system/admins",
    requireAdmin,
    requireOwner,
    wrap(async (req, res) => {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      const role = ["admin", "viewer"].includes(String(req.body?.role)) ? (String(req.body.role) as "admin" | "viewer") : "admin";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 8) {
        res.status(400).json({ error: "Valid email and a password of 8+ characters are needed" });
        return;
      }
      await store.upsertAdmin(email, hashPassword(password), role);
      await store.setAdminRole(email, role);
      await store.audit(req.admin!.email, "admin_create", `${email} (${role})`);
      res.json({ ok: true });
    })
  );

  router.post(
    "/system/admins/role",
    requireAdmin,
    requireOwner,
    wrap(async (req, res) => {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const role = String(req.body?.role || "");
      if (!["admin", "viewer"].includes(role)) {
        res.status(400).json({ error: "Role must be admin or viewer (owner is set by env)" });
        return;
      }
      if (email === config.adminEmail) {
        res.status(400).json({ error: "The owner account's role cannot be changed here" });
        return;
      }
      await store.setAdminRole(email, role as "admin" | "viewer");
      await store.audit(req.admin!.email, "admin_role", `${email} -> ${role}`);
      res.json({ ok: true });
    })
  );

  router.get(
    "/export/:table.csv",
    requireAdmin,
    wrap(async (req, res) => {
      const table = req.params.table;
      let csv: string;
      if (table === "users") {
        const users = await store.listAppUsers("", "");
        csv = toCsv(
          ["id", "email", "name", "plan", "premiumUntil", "banned", "appVersion", "platform", "createdAt", "lastSeenAt"],
          users.map(publicAppUser)
        );
      } else if (table === "payments") {
        const payments = await store.listPayments("");
        csv = toCsv(
          ["id", "userEmail", "amount", "phone", "reference", "status", "plan", "createdAt"],
          payments as unknown as Record<string, unknown>[]
        );
      } else if (table === "notifications") {
        const history = await store.listNotifications();
        csv = toCsv(
          ["id", "title", "body", "audience", "deepLink", "status", "createdBy", "createdAt", "sentAt"],
          history as unknown as Record<string, unknown>[]
        );
      } else if (table === "audit") {
        const audit = await store.listAudit();
        csv = toCsv(["id", "actor", "action", "detail", "createdAt"], audit as unknown as Record<string, unknown>[]);
      } else {
        res.status(404).json({ error: "Unknown export. Use users, payments, notifications or audit." });
        return;
      }
      await store.audit(req.admin!.email, "export_csv", table);
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="cinemax-${table}.csv"`);
      res.send(csv);
    })
  );

  // ---------------- App accounts layer (for the next app update) ----------------
  // Real register/login/premium/payment records. The app does not call these
  // yet — accounts launch with that update — but the tables and routes are
  // live so the dashboard reads real data from day one.
  router.post(
    "/app/register",
    wrap(async (req, res) => {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const name = String(req.body?.name || "").trim();
      const password = String(req.body?.password || "");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 6) {
        res.status(400).json({ error: "Valid email and a password of 6+ characters are needed" });
        return;
      }
      try {
        const user = await store.createAppUser(email, name, hashPassword(password));
        await store.touchAppUser(user.id, String(req.body?.appVersion || "") || null, String(req.body?.platform || "") || null);
        res.status(201).json({ user: publicAppUser(user) });
      } catch (err) {
        if ((err as Error).message === "email_taken") {
          res.status(409).json({ error: "That email already has an account" });
          return;
        }
        throw err;
      }
    })
  );

  router.post(
    "/app/login",
    wrap(async (req, res) => {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      const user = await store.getAppUserByEmail(email);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        res.status(401).json({ error: "Wrong email or password" });
        return;
      }
      if (user.banned) {
        res.status(403).json({ error: "This account is banned" });
        return;
      }
      await store.touchAppUser(user.id, String(req.body?.appVersion || "") || null, String(req.body?.platform || "") || null);
      res.json({ user: publicAppUser(user) });
    })
  );

  router.post(
    "/app/payments/initiate",
    wrap(async (req, res) => {
      const userId = String(req.body?.userId || "");
      const phone = String(req.body?.phone || "").trim();
      const amount = Number(req.body?.amount || 0);
      const user = userId ? await store.getAppUserById(userId) : null;
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      if (!phone || !(amount > 0)) {
        res.status(400).json({ error: "Phone and a positive amount are needed" });
        return;
      }
      const payment = await store.createPayment({
        userId: user.id, amount, phone, reference: null, checkoutId: null,
        status: "pending", plan: "premium",
      });
      const payhero = await payheroCreds();
      if (!payhero.configured) {
        res.status(201).json({
          payment,
          note: "Payment recorded as pending. PayHero is not set yet, so no M-Pesa prompt was sent — add it in the admin Settings to go live.",
        });
        return;
      }
      // PayHero STK push (same provider as the Cinemax API).
      try {
        const auth = Buffer.from(`${payhero.username}:${payhero.password}`).toString("base64");
        const stk = await fetch("https://backend.payhero.co.ke/api/v2/payments", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
          body: JSON.stringify({
            amount,
            phone_number: phone,
            channel_id: Number(payhero.channelId),
            provider: "m-pesa",
            external_reference: payment.id,
            customer_name: user.name || user.email,
            callback_url: payhero.publicUrl ? `${payhero.publicUrl}/api/app/payments/callback` : undefined,
          }),
        });
        const data = (await stk.json().catch(() => ({}))) as Record<string, unknown>;
        if (!stk.ok) {
          await store.setPaymentStatus(payment.id, "failed");
          res.status(502).json({ error: `PayHero refused: ${JSON.stringify(data).slice(0, 200)}`, payment });
          return;
        }
        res.status(201).json({ payment, note: "M-Pesa prompt sent. Premium activates on the PayHero callback." });
      } catch (err) {
        await store.setPaymentStatus(payment.id, "failed");
        res.status(502).json({ error: `Could not reach PayHero: ${(err as Error).message}`, payment });
      }
    })
  );

  router.post(
    "/app/payments/callback",
    wrap(async (req, res) => {
      // PayHero posts the result here; external_reference is our payment id.
      const paymentId = String(req.body?.external_reference || req.body?.ExternalReference || "");
      const success = req.body?.success === true || String(req.body?.status || "").toLowerCase() === "success";
      const reference = String(req.body?.mpesa_receipt_number || req.body?.reference || "") || null;
      const payment = paymentId ? await store.getPayment(paymentId) : null;
      if (!payment) {
        res.status(404).json({ error: "Unknown payment" });
        return;
      }
      if (success && payment.status === "pending") {
        await store.setPaymentStatus(payment.id, "success", reference);
        await store.grantPremium(payment.userId, 30);
        await store.audit("payhero", "payment_success", `${payment.userEmail} KES ${payment.amount}`);
        void fireWebhook("payment_success", { email: payment.userEmail, amount: payment.amount });
      } else if (!success && payment.status === "pending") {
        await store.setPaymentStatus(payment.id, "failed", reference);
      }
      res.json({ ok: true });
    })
  );

  // Analytics + crash ingestion for the app update that reports them.
  router.post(
    "/app/event",
    wrap(async (req, res) => {
      const kind = String(req.body?.kind || "");
      if (!["watch", "search", "download", "share", "open"].includes(kind)) {
        res.status(400).json({ error: "kind must be watch, search, download, share or open" });
        return;
      }
      await store.recordEvent(
        kind,
        String(req.body?.userId || "") || null,
        String(req.body?.titleId || "") || null,
        String(req.body?.titleName || "") || null,
        String(req.body?.query || "") || null,
        String(req.body?.appVersion || "") || null
      );
      res.json({ ok: true });
    })
  );

  router.post(
    "/app/crash",
    wrap(async (req, res) => {
      const message = String(req.body?.message || "").trim();
      if (!message) {
        res.status(400).json({ error: "message is needed" });
        return;
      }
      await store.recordCrash(
        String(req.body?.appVersion || "") || null,
        String(req.body?.platform || "") || null,
        message.slice(0, 1000),
        String(req.body?.stack || "").slice(0, 8000) || null
      );
      res.json({ ok: true });
    })
  );

  // ---------------- Settings (dashboard-managed config) ----------------
  router.get(
    "/settings",
    requireAdmin,
    wrap(async (_req, res) => {
      res.json({
        settings: await listSettingStates(store),
        note: "Saved here, encrypted in the database, effective immediately — no Vercel env, no redeploy. Admin email/password stay in env because they are the login itself. Env vars still work as fallback; a value saved here wins. Secrets are never shown again after saving, only the last 4 characters.",
      });
    })
  );

  router.put(
    "/settings/:key",
    requireAdmin,
    requireOwner,
    wrap(async (req, res) => {
      const value = String(req.body?.value || "").trim();
      try {
        const state = await saveSetting(store, req.params.key, value, req.admin!.email);
        res.json({ setting: state });
      } catch (err) {
        if ((err as Error).message === "unknown_setting") {
          res.status(400).json({ error: "Unknown setting" });
          return;
        }
        throw err;
      }
    })
  );

  // ---------------- Connected devices (OneSignal) ----------------
  router.get(
    "/devices",
    requireAdmin,
    wrap(async (_req, res) => {
      const creds = await onesignalCreds();
      const result = await listDevices(creds);
      res.json({ ...result, onesignalAppId: creds.appId });
    })
  );

  // ---------------- Live now ----------------
  router.get(
    "/live",
    requireAdmin,
    wrap(async (_req, res) => {
      const creds = await onesignalCreds();
      const [events, devices] = await Promise.all([
        store.recentEvents(15),
        listDevices(creds),
      ]);
      const watching = events.filter((e) => e.kind === "watch");
      const byTitle = new Map<string, { titleName: string; viewers: number }>();
      for (const e of watching) {
        const k = e.titleId || e.titleName || "unknown";
        const row = byTitle.get(k) || { titleName: e.titleName || k, viewers: 0 };
        row.viewers += 1;
        byTitle.set(k, row);
      }
      const activeDevices = devices.devices.filter(
        (d) => d.lastActiveAt && Date.now() - new Date(d.lastActiveAt).getTime() < 15 * 60000
      );
      res.json({
        windowMinutes: 15,
        watchingNow: [...byTitle.values()].sort((a, b) => b.viewers - a.viewers),
        recentEvents: events.slice(0, 50),
        activeDevices,
        devicesConfigured: devices.configured,
        note: events.length === 0
          ? "No app events in the last 15 minutes. Live watching fills in once the app reports watch/open events (POST /api/app/event is ready). Device activity above is real OneSignal last-active data."
          : null,
      });
    })
  );

  // ---------------- Collections + scheduling ----------------
  router.get("/collections", requireAdmin, wrap(async (_req, res) => {
    res.json({ collections: await getList("collections") });
  }));
  router.post("/collections", requireAdmin, requireWriter, wrap(async (req, res) => {
    const name = String(req.body?.name || "").trim();
    if (!name) { res.status(400).json({ error: "Collection name is needed" }); return; }
    const items = await getList("collections");
    const item: Item = {
      id: randomUUID(), createdAt: new Date().toISOString(), name,
      titleIds: String(req.body?.titleIds || "").split(/[,\s]+/).filter(Boolean),
      startsAt: String(req.body?.startsAt || "") || null,
      endsAt: String(req.body?.endsAt || "") || null,
      active: true,
    };
    items.unshift(item);
    await saveList("collections", items, req.admin!.email);
    await store.audit(req.admin!.email, "collection_create", name);
    res.json({ collection: item });
  }));
  router.post("/collections/:id/active", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = await getList("collections");
    const item = items.find((i) => i.id === req.params.id);
    if (!item) { res.status(404).json({ error: "Collection not found" }); return; }
    item.active = Boolean(req.body?.active);
    await saveList("collections", items, req.admin!.email);
    await store.audit(req.admin!.email, "collection_toggle", `${String(item.name)} active=${item.active}`);
    res.json({ collection: item });
  }));
  router.delete("/collections/:id", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = (await getList("collections")).filter((i) => i.id !== req.params.id);
    await saveList("collections", items, req.admin!.email);
    await store.audit(req.admin!.email, "collection_delete", req.params.id);
    res.json({ ok: true });
  }));

  // ---------------- Automation rules ----------------
  const AUTOMATION_KINDS: Record<string, { label: string; title: string; body: string; audience: string }> = {
    new_episode: { label: "New drama episode", title: "New episode just dropped", body: "Open Cinemax and keep watching your drama.", audience: "all" },
    winback: { label: "Win-back (7 days away)", title: "We saved your spot", body: "New movies and dramas landed while you were away. Come see.", audience: "all" },
    premium_expiry: { label: "Premium expiry reminder", title: "Your premium ends soon", body: "Renew in the app to keep locked episodes and priority downloads.", audience: "premium" },
    continue_watching: { label: "Continue watching", title: "Pick up where you left off", body: "Your next episode is waiting in Cinemax.", audience: "all" },
  };
  router.get("/automation", requireAdmin, wrap(async (_req, res) => {
    const [rules, users] = await Promise.all([getList("automation_rules"), store.listAppUsers("", "")]);
    const now = Date.now();
    res.json({
      rules, kinds: AUTOMATION_KINDS,
      signals: {
        premiumExpiring7d: users.filter((u) => u.plan === "premium" && u.premiumUntil &&
          new Date(u.premiumUntil).getTime() > now && new Date(u.premiumUntil).getTime() < now + 7 * 864e5).length,
        inactive7d: users.filter((u) => !u.lastSeenAt || new Date(u.lastSeenAt).getTime() < now - 7 * 864e5).length,
        totalUsers: users.length,
      },
      note: "Rules are stored now. Running a rule creates a ready-to-send draft in Notifications (never auto-sends) — you confirm the send. Fully automatic sending starts once the app reports episode/account events.",
    });
  }));
  router.post("/automation", requireAdmin, requireWriter, wrap(async (req, res) => {
    const kind = String(req.body?.kind || "");
    if (!AUTOMATION_KINDS[kind]) { res.status(400).json({ error: "Unknown automation kind" }); return; }
    const items = await getList("automation_rules");
    const item: Item = { id: randomUUID(), createdAt: new Date().toISOString(), kind,
      label: AUTOMATION_KINDS[kind].label, active: true, lastRunAt: null, runs: 0 };
    items.unshift(item);
    await saveList("automation_rules", items, req.admin!.email);
    await store.audit(req.admin!.email, "automation_create", kind);
    res.json({ rule: item });
  }));
  router.post("/automation/:id/active", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = await getList("automation_rules");
    const item = items.find((i) => i.id === req.params.id);
    if (!item) { res.status(404).json({ error: "Rule not found" }); return; }
    item.active = Boolean(req.body?.active);
    await saveList("automation_rules", items, req.admin!.email);
    res.json({ rule: item });
  }));
  router.post("/automation/:id/run", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = await getList("automation_rules");
    const item = items.find((i) => i.id === req.params.id);
    if (!item) { res.status(404).json({ error: "Rule not found" }); return; }
    const tpl = AUTOMATION_KINDS[String(item.kind)];
    const draft = await store.createNotification({
      title: tpl.title, body: tpl.body, audience: tpl.audience,
      targetUserId: null, deepLink: null, createdBy: req.admin!.email,
    });
    item.lastRunAt = new Date().toISOString();
    item.runs = Number(item.runs || 0) + 1;
    await saveList("automation_rules", items, req.admin!.email);
    await store.audit(req.admin!.email, "automation_run", `${String(item.kind)} → draft ${draft.id}`);
    res.json({ ok: true, draftId: draft.id, note: "Draft created in Notifications. Review and tap Send there — nothing was sent yet." });
  }));

  // ---------------- Experiments / feature flags ----------------
  router.get("/experiments", requireAdmin, wrap(async (_req, res) => {
    res.json({ flags: await getList("feature_flags"),
      note: "Flags are published to the app via /api/app/config. Rollout % is honoured once the app checks flags." });
  }));
  router.post("/experiments", requireAdmin, requireWriter, wrap(async (req, res) => {
    const key = String(req.body?.key || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!key) { res.status(400).json({ error: "Flag key is needed (letters, numbers, - _)" }); return; }
    const items = await getList("feature_flags");
    const existing = items.find((i) => i.key === key);
    const rollout = Math.max(0, Math.min(100, Number(req.body?.rolloutPercent ?? 100)));
    if (existing) {
      existing.enabled = Boolean(req.body?.enabled);
      existing.rolloutPercent = rollout;
      existing.active = true;
    } else {
      items.unshift({ id: randomUUID(), createdAt: new Date().toISOString(), key,
        description: String(req.body?.description || ""), enabled: Boolean(req.body?.enabled),
        rolloutPercent: rollout, active: true });
    }
    await saveList("feature_flags", items, req.admin!.email);
    await store.audit(req.admin!.email, "flag_save", `${key} enabled=${Boolean(req.body?.enabled)} rollout=${rollout}%`);
    res.json({ flags: items });
  }));
  router.delete("/experiments/:id", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = (await getList("feature_flags")).filter((i) => i.id !== req.params.id);
    await saveList("feature_flags", items, req.admin!.email);
    await store.audit(req.admin!.email, "flag_delete", req.params.id);
    res.json({ ok: true });
  }));

  // ---------------- Support inbox + FAQ ----------------
  router.get("/support", requireAdmin, wrap(async (_req, res) => {
    const [tickets, faq] = await Promise.all([getList("support_tickets"), getList("faq")]);
    res.json({ tickets, faq,
      note: "Tickets arrive via POST /api/app/support once the app help screen ships. FAQ below is published to the app immediately via /api/app/config." });
  }));
  router.post("/support/:id/reply", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = await getList("support_tickets");
    const item = items.find((i) => i.id === req.params.id);
    if (!item) { res.status(404).json({ error: "Ticket not found" }); return; }
    item.reply = String(req.body?.reply || "").trim();
    item.status = String(req.body?.status || "answered");
    item.repliedAt = new Date().toISOString();
    item.repliedBy = req.admin!.email;
    await saveList("support_tickets", items, req.admin!.email);
    await store.audit(req.admin!.email, "support_reply", String(item.email || item.id));
    res.json({ ticket: item });
  }));
  router.post("/support/faq", requireAdmin, requireWriter, wrap(async (req, res) => {
    const question = String(req.body?.question || "").trim();
    const answer = String(req.body?.answer || "").trim();
    if (!question || !answer) { res.status(400).json({ error: "Question and answer are both needed" }); return; }
    const items = await getList("faq");
    items.push({ id: randomUUID(), createdAt: new Date().toISOString(), question, answer });
    await saveList("faq", items, req.admin!.email);
    await store.audit(req.admin!.email, "faq_add", question.slice(0, 80));
    res.json({ faq: items });
  }));
  router.delete("/support/faq/:id", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = (await getList("faq")).filter((i) => i.id !== req.params.id);
    await saveList("faq", items, req.admin!.email);
    res.json({ ok: true });
  }));

  // ---------------- Moderation ----------------
  router.get("/moderation", requireAdmin, wrap(async (_req, res) => {
    const [reports, blocked] = await Promise.all([getList("moderation_reports"), getList("blocked_words")]);
    res.json({ reports, blockedWords: blocked.map((b) => String(b.word)),
      note: "Reports arrive via POST /api/app/report once comments launch. Blocked words are stored now and enforced by the app/backend when comments go live." });
  }));
  router.post("/moderation/blocked-words", requireAdmin, requireWriter, wrap(async (req, res) => {
    const words = String(req.body?.words || "").split(/[,\n]+/).map((w) => w.trim().toLowerCase()).filter(Boolean);
    const items = words.map((word) => ({ id: randomUUID(), createdAt: new Date().toISOString(), word }));
    await saveList("blocked_words", items, req.admin!.email);
    await store.audit(req.admin!.email, "blocked_words", `${words.length} words`);
    res.json({ blockedWords: words });
  }));
  router.post("/moderation/:id/resolve", requireAdmin, requireWriter, wrap(async (req, res) => {
    const items = await getList("moderation_reports");
    const item = items.find((i) => i.id === req.params.id);
    if (!item) { res.status(404).json({ error: "Report not found" }); return; }
    item.status = String(req.body?.status || "resolved");
    item.resolvedBy = req.admin!.email;
    item.resolvedAt = new Date().toISOString();
    await saveList("moderation_reports", items, req.admin!.email);
    await store.audit(req.admin!.email, "moderation_resolve", `${item.id} → ${String(item.status)}`);
    res.json({ report: item });
  }));

  // ---------------- Fraud & abuse signals ----------------
  router.get("/fraud", requireAdmin, wrap(async (_req, res) => {
    const [users, payments] = await Promise.all([store.listAppUsers("", ""), store.listPayments("")]);
    const phoneCounts = new Map<string, number>();
    for (const p of payments) phoneCounts.set(p.phone, (phoneCounts.get(p.phone) || 0) + 1);
    const failedByPhone = new Map<string, number>();
    for (const p of payments.filter((x) => x.status === "failed"))
      failedByPhone.set(p.phone, (failedByPhone.get(p.phone) || 0) + 1);
    res.json({
      bannedUsers: users.filter((u) => u.banned).map(publicAppUser),
      repeatPhones: [...phoneCounts.entries()].filter(([, n]) => n >= 3)
        .map(([phone, paymentsCount]) => ({ phone, payments: paymentsCount })),
      failedPhones: [...failedByPhone.entries()].filter(([, n]) => n >= 2)
        .map(([phone, failures]) => ({ phone, failures })),
      refunded: payments.filter((p) => p.status === "refunded"),
      note: users.length === 0
        ? "No accounts yet, so no abuse signals to show. Shared-account and device-count flags switch on when accounts + device reporting launch."
        : "Signals from real account/payment records. Shared-account device flags need app device reporting.",
    });
  }));

  // ---------------- Changelog + webhook test (Developer) ----------------
  router.get("/developer", requireAdmin, wrap(async (_req, res) => {
    const [changelog, webhook] = await Promise.all([
      getList("changelog"), getSetting(store, "WEBHOOK_URL")]);
    res.json({ changelog, webhookSet: Boolean(webhook),
      note: "Changelog is published to the app via /api/app/config (update popup notes). Webhook URL is set in Settings; events POST as JSON." });
  }));
  router.post("/developer/changelog", requireAdmin, requireWriter, wrap(async (req, res) => {
    const version = String(req.body?.version || "").trim();
    const notes = String(req.body?.notes || "").trim();
    if (!version || !notes) { res.status(400).json({ error: "Version and notes are both needed" }); return; }
    const items = await getList("changelog");
    items.unshift({ id: randomUUID(), createdAt: new Date().toISOString(), version, notes });
    await saveList("changelog", items, req.admin!.email);
    await store.audit(req.admin!.email, "changelog_add", version);
    res.json({ changelog: items });
  }));
  router.post("/developer/webhook-test", requireAdmin, requireWriter, wrap(async (req, res) => {
    const url = await getSetting(store, "WEBHOOK_URL");
    if (!url) { res.status(400).json({ error: "Set WEBHOOK_URL in Settings first" }); return; }
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "test", at: new Date().toISOString(), data: { from: "Cinemax Admin" } }),
        signal: AbortSignal.timeout(8000) });
      await store.audit(req.admin!.email, "webhook_test", `HTTP ${r.status}`);
      res.json({ ok: r.ok, status: r.status });
    } catch (err) {
      res.status(502).json({ error: `Webhook unreachable: ${(err as Error).message}` });
    }
  }));

  // ---------------- App-facing ingestion: support, reports, referrals ----------------
  router.post("/app/support", wrap(async (req, res) => {
    const message = String(req.body?.message || "").trim();
    if (!message) { res.status(400).json({ error: "message is needed" }); return; }
    const items = await getList("support_tickets");
    const item: Item = { id: randomUUID(), createdAt: new Date().toISOString(),
      email: String(req.body?.email || "") || null,
      userId: String(req.body?.userId || "") || null,
      message: message.slice(0, 2000), status: "open", reply: null };
    items.unshift(item);
    await saveList("support_tickets", items, "app");
    void fireWebhook("support_ticket", { email: item.email, message: String(item.message).slice(0, 200) });
    res.status(201).json({ ok: true, ticketId: item.id });
  }));
  router.post("/app/report", wrap(async (req, res) => {
    const reason = String(req.body?.reason || "").trim();
    if (!reason) { res.status(400).json({ error: "reason is needed" }); return; }
    const items = await getList("moderation_reports");
    const item: Item = { id: randomUUID(), createdAt: new Date().toISOString(),
      kind: String(req.body?.kind || "comment"), targetId: String(req.body?.targetId || "") || null,
      reporterId: String(req.body?.reporterId || "") || null,
      reason: reason.slice(0, 1000), status: "open" };
    items.unshift(item);
    await saveList("moderation_reports", items, "app");
    res.status(201).json({ ok: true, reportId: item.id });
  }));
  router.post("/app/referral", wrap(async (req, res) => {
    const code = String(req.body?.code || "").trim().toUpperCase();
    if (!code) { res.status(400).json({ error: "code is needed" }); return; }
    const items = await getList("referrals");
    const item: Item = { id: randomUUID(), createdAt: new Date().toISOString(), code,
      referrerUserId: String(req.body?.referrerUserId || "") || null,
      referredUserId: String(req.body?.referredUserId || "") || null };
    items.unshift(item);
    await saveList("referrals", items, "app");
    void fireWebhook("referral", { code });
    res.status(201).json({ ok: true });
  }));

  return router;
}
