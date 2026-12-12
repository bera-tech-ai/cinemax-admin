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
import { config, hasAdminLogin, hasDatabase, hasOneSignalKey, hasPayHero } from "./config";
import { fetchManifest, runHealthChecks } from "./health";
import { sendPush, subscriberStats } from "./onesignal";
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

  // ---------------- Auth ----------------
  router.get("/auth/status", (_req, res) => {
    res.json({
      loginConfigured: hasAdminLogin,
      databaseConnected: hasDatabase,
      store: store.kind,
      onesignalConfigured: hasOneSignalKey,
      payheroConfigured: hasPayHero,
    });
  });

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

  // ---------------- Overview ----------------
  router.get(
    "/overview",
    requireAdmin,
    wrap(async (_req, res) => {
      const [stats, subscribers, manifest] = await Promise.all([
        store.overview(),
        subscriberStats(),
        fetchManifest(),
      ]);
      res.json({
        stats,
        accountsLaunched: stats.totalUsers > 0,
        subscribers,
        onesignalAppId: config.onesignalAppId,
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
      res.json({
        payments,
        totals: {
          revenueKes: all.filter((p) => p.status === "success").reduce((s, p) => s + p.amount, 0),
          success: all.filter((p) => p.status === "success").length,
          failed: all.filter((p) => p.status === "failed").length,
          pending: all.filter((p) => p.status === "pending").length,
          refunded: all.filter((p) => p.status === "refunded").length,
        },
        payheroConfigured: hasPayHero,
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
      const [history, subscribers] = await Promise.all([store.listNotifications(), subscriberStats()]);
      res.json({ history, subscribers, onesignalConfigured: hasOneSignalKey, onesignalAppId: config.onesignalAppId });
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
      const result = await sendPush({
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
      if (!["feature", "pin_drama", "hide"].includes(kind)) {
        res.status(400).json({ error: "Kind must be feature, pin_drama or hide" });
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
  const defaultAppControl = {
    updatePopup: { enabled: false, version: "", message: "", forceUpdate: false },
    maintenance: { enabled: false, message: "" },
  };

  router.get(
    "/app-control",
    requireAdmin,
    wrap(async (_req, res) => {
      const [saved, manifest] = await Promise.all([store.getConfig("app_control"), fetchManifest()]);
      res.json({
        config: saved || defaultAppControl,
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
      };
      await store.setConfig("app_control", value, req.admin!.email);
      await store.audit(req.admin!.email, "app_control", JSON.stringify(value));
      res.json({ config: value });
    })
  );

  // Public read for the app (no secrets in here): update popup + maintenance.
  router.get(
    "/app/config",
    wrap(async (_req, res) => {
      const saved = await store.getConfig("app_control");
      const controls = await store.listContentControls();
      res.json({
        ...(saved || defaultAppControl),
        featured: controls.filter((c) => c.kind === "feature" && c.active),
        pinnedDramas: controls.filter((c) => c.kind === "pin_drama" && c.active),
        hiddenTitleIds: controls.filter((c) => c.kind === "hide" && c.active).map((c) => c.titleId),
      });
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
        onesignalConfigured: hasOneSignalKey,
        payheroConfigured: hasPayHero,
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
      const [promos, counts] = await Promise.all([store.listPromos(), store.growthCounts()]);
      res.json({ promos, counts });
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
      if (!hasPayHero) {
        res.status(201).json({
          payment,
          note: "Payment recorded as pending. PayHero env vars are not set yet, so no M-Pesa prompt was sent — set PAYHERO_USERNAME/PASSWORD/CHANNEL_ID to go live.",
        });
        return;
      }
      // PayHero STK push (same provider as the Cinemax API).
      try {
        const auth = Buffer.from(`${config.payheroUsername}:${config.payheroPassword}`).toString("base64");
        const stk = await fetch("https://backend.payhero.co.ke/api/v2/payments", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}` },
          body: JSON.stringify({
            amount,
            phone_number: phone,
            channel_id: Number(config.payheroChannelId),
            provider: "m-pesa",
            external_reference: payment.id,
            customer_name: user.name || user.email,
            callback_url: config.publicUrl ? `${config.publicUrl}/api/app/payments/callback` : undefined,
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

  return router;
}
