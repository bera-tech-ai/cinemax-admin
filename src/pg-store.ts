"use strict";
import { Pool } from "pg";
import { config } from "./config";
import {
  AdminUser,
  AnalyticsSummary,
  ApiCustomer,
  AppPayment,
  AppUser,
  AuditEntry,
  ContentControl,
  CrashReport,
  NotificationRecord,
  OverviewStats,
  PromoCode,
  RecentEvent,
  Store,
  maskApiKey,
} from "./store";

const S = "cinemax_admin"; // isolated schema, same pattern as cinemax_api

function iso(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toAdmin(r: Record<string, unknown>): AdminUser {
  return {
    id: String(r.id), email: String(r.email), passwordHash: String(r.password_hash),
    role: String(r.role) as AdminUser["role"],
    otpSecret: r.otp_secret ? String(r.otp_secret) : null,
    otpEnabled: Boolean(r.otp_enabled), createdAt: iso(r.created_at) || "",
  };
}

function toAppUser(r: Record<string, unknown>): AppUser {
  return {
    id: String(r.id), email: String(r.email), name: String(r.name),
    passwordHash: String(r.password_hash), plan: String(r.plan),
    premiumUntil: iso(r.premium_until), banned: Boolean(r.banned),
    appVersion: r.app_version ? String(r.app_version) : null,
    platform: r.platform ? String(r.platform) : null,
    createdAt: iso(r.created_at) || "", lastSeenAt: iso(r.last_seen_at),
  };
}

function toPayment(r: Record<string, unknown>): AppPayment {
  return {
    id: String(r.id), userId: String(r.user_id),
    userEmail: r.user_email ? String(r.user_email) : "",
    amount: Number(r.amount), phone: String(r.phone),
    reference: r.reference ? String(r.reference) : null,
    checkoutId: r.checkout_id ? String(r.checkout_id) : null,
    status: String(r.status), plan: String(r.plan),
    createdAt: iso(r.created_at) || "", updatedAt: iso(r.updated_at) || "",
  };
}

export class PgStore implements Store {
  kind: "postgres" = "postgres";
  private pool: Pool;

  constructor() {
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      ssl: { rejectUnauthorized: false },
      max: 5,
    });
  }

  async init(): Promise<void> {
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${S}`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${S}.admin_users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        otp_secret TEXT,
        otp_enabled BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${S}.app_users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'free',
        premium_until TIMESTAMPTZ,
        banned BOOLEAN NOT NULL DEFAULT false,
        app_version TEXT,
        platform TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_seen_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS ${S}.app_payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES ${S}.app_users(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL,
        phone TEXT NOT NULL,
        reference TEXT,
        checkout_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        plan TEXT NOT NULL DEFAULT 'premium',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${S}.notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        audience TEXT NOT NULL DEFAULT 'all',
        target_user_id UUID,
        deep_link TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        onesignal_id TEXT,
        error TEXT,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        sent_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS ${S}.content_controls (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        kind TEXT NOT NULL,
        title_id TEXT NOT NULL,
        title_name TEXT NOT NULL DEFAULT '',
        note TEXT,
        active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (kind, title_id)
      );
      CREATE TABLE IF NOT EXISTS ${S}.app_config (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${S}.promo_codes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE,
        percent_off INTEGER NOT NULL DEFAULT 0,
        max_uses INTEGER,
        uses INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ,
        active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${S}.referrals (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        referrer_user_id UUID,
        referred_user_id UUID,
        code TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${S}.analytics_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        kind TEXT NOT NULL,
        user_id UUID,
        title_id TEXT,
        title_name TEXT,
        query TEXT,
        app_version TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS analytics_events_kind_idx ON ${S}.analytics_events(kind, created_at);
      CREATE TABLE IF NOT EXISTS ${S}.crash_reports (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        app_version TEXT,
        platform TEXT,
        message TEXT NOT NULL,
        stack TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${S}.audit_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
  }

  async getAdminByEmail(email: string): Promise<AdminUser | null> {
    const r = await this.pool.query(`SELECT * FROM ${S}.admin_users WHERE email = $1`, [email.toLowerCase()]);
    return r.rows[0] ? toAdmin(r.rows[0]) : null;
  }
  async upsertAdmin(email: string, passwordHash: string, role: AdminUser["role"]): Promise<AdminUser> {
    const r = await this.pool.query(
      `INSERT INTO ${S}.admin_users (email, password_hash, role) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash,
         role = CASE WHEN EXCLUDED.role = 'owner' THEN 'owner' ELSE ${S}.admin_users.role END
       RETURNING *`,
      [email.toLowerCase(), passwordHash, role]
    );
    return toAdmin(r.rows[0]);
  }
  async listAdmins(): Promise<AdminUser[]> {
    const r = await this.pool.query(`SELECT * FROM ${S}.admin_users ORDER BY created_at`);
    return r.rows.map(toAdmin);
  }
  async setAdminOtp(email: string, secret: string | null, enabled: boolean): Promise<void> {
    await this.pool.query(
      `UPDATE ${S}.admin_users SET otp_secret = $2, otp_enabled = $3 WHERE email = $1`,
      [email.toLowerCase(), secret, enabled]
    );
  }
  async setAdminRole(email: string, role: AdminUser["role"]): Promise<void> {
    await this.pool.query(`UPDATE ${S}.admin_users SET role = $2 WHERE email = $1`, [email.toLowerCase(), role]);
  }

  async createAppUser(email: string, name: string, passwordHash: string): Promise<AppUser> {
    try {
      const r = await this.pool.query(
        `INSERT INTO ${S}.app_users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING *`,
        [email.toLowerCase(), name, passwordHash]
      );
      return toAppUser(r.rows[0]);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new Error("email_taken");
      throw err;
    }
  }
  async getAppUserByEmail(email: string): Promise<AppUser | null> {
    const r = await this.pool.query(`SELECT * FROM ${S}.app_users WHERE email = $1`, [email.toLowerCase()]);
    return r.rows[0] ? toAppUser(r.rows[0]) : null;
  }
  async getAppUserById(id: string): Promise<AppUser | null> {
    const r = await this.pool.query(`SELECT * FROM ${S}.app_users WHERE id = $1`, [id]).catch(() => ({ rows: [] as Record<string, unknown>[] }));
    return r.rows[0] ? toAppUser(r.rows[0]) : null;
  }
  async listAppUsers(query: string, plan: string): Promise<AppUser[]> {
    const r = await this.pool.query(
      `SELECT * FROM ${S}.app_users
       WHERE ($1 = '' OR email ILIKE '%' || $1 || '%' OR name ILIKE '%' || $1 || '%')
         AND ($2 = '' OR ($2 = 'premium' AND plan = 'premium' AND (premium_until IS NULL OR premium_until > now()))
              OR ($2 = 'free' AND NOT (plan = 'premium' AND (premium_until IS NULL OR premium_until > now())))
              OR ($2 = 'banned' AND banned))
       ORDER BY created_at DESC LIMIT 500`,
      [query, plan]
    );
    return r.rows.map(toAppUser);
  }
  async grantPremium(userId: string, days: number): Promise<AppUser | null> {
    const r = await this.pool.query(
      `UPDATE ${S}.app_users SET plan = 'premium',
         premium_until = GREATEST(COALESCE(premium_until, now()), now()) + ($2 || ' days')::interval
       WHERE id = $1 RETURNING *`,
      [userId, String(days)]
    ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
    return r.rows[0] ? toAppUser(r.rows[0]) : null;
  }
  async revokePremium(userId: string): Promise<AppUser | null> {
    const r = await this.pool.query(
      `UPDATE ${S}.app_users SET plan = 'free', premium_until = NULL WHERE id = $1 RETURNING *`,
      [userId]
    ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
    return r.rows[0] ? toAppUser(r.rows[0]) : null;
  }
  async setBanned(userId: string, banned: boolean): Promise<AppUser | null> {
    const r = await this.pool.query(
      `UPDATE ${S}.app_users SET banned = $2 WHERE id = $1 RETURNING *`,
      [userId, banned]
    ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
    return r.rows[0] ? toAppUser(r.rows[0]) : null;
  }
  async touchAppUser(userId: string, appVersion: string | null, platform: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE ${S}.app_users SET last_seen_at = now(),
         app_version = COALESCE($2, app_version), platform = COALESCE($3, platform)
       WHERE id = $1`,
      [userId, appVersion, platform]
    ).catch(() => undefined);
  }

  async createPayment(p: Omit<AppPayment, "id" | "createdAt" | "updatedAt" | "userEmail">): Promise<AppPayment> {
    const r = await this.pool.query(
      `INSERT INTO ${S}.app_payments (user_id, amount, phone, reference, checkout_id, status, plan)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [p.userId, p.amount, p.phone, p.reference, p.checkoutId, p.status, p.plan]
    );
    const user = await this.getAppUserById(p.userId);
    const payment = toPayment(r.rows[0]);
    payment.userEmail = user ? user.email : "";
    return payment;
  }
  async listPayments(status: string): Promise<AppPayment[]> {
    const r = await this.pool.query(
      `SELECT p.*, u.email AS user_email FROM ${S}.app_payments p
       JOIN ${S}.app_users u ON u.id = p.user_id
       WHERE ($1 = '' OR p.status = $1) ORDER BY p.created_at DESC LIMIT 500`,
      [status]
    );
    return r.rows.map(toPayment);
  }
  async getPayment(id: string): Promise<AppPayment | null> {
    const r = await this.pool.query(
      `SELECT p.*, u.email AS user_email FROM ${S}.app_payments p
       JOIN ${S}.app_users u ON u.id = p.user_id WHERE p.id = $1`,
      [id]
    ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
    return r.rows[0] ? toPayment(r.rows[0]) : null;
  }
  async setPaymentStatus(id: string, status: string, reference?: string | null): Promise<AppPayment | null> {
    await this.pool.query(
      `UPDATE ${S}.app_payments SET status = $2, reference = COALESCE($3, reference), updated_at = now()
       WHERE id = $1`,
      [id, status, reference || null]
    ).catch(() => undefined);
    return this.getPayment(id);
  }

  async createNotification(n: Omit<NotificationRecord, "id" | "createdAt" | "sentAt" | "onesignalId" | "error" | "status">): Promise<NotificationRecord> {
    const r = await this.pool.query(
      `INSERT INTO ${S}.notifications (title, body, audience, target_user_id, deep_link, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [n.title, n.body, n.audience, n.targetUserId, n.deepLink, n.createdBy]
    );
    return this.toNotification(r.rows[0]);
  }
  private toNotification(r: Record<string, unknown>): NotificationRecord {
    return {
      id: String(r.id), title: String(r.title), body: String(r.body),
      audience: String(r.audience),
      targetUserId: r.target_user_id ? String(r.target_user_id) : null,
      deepLink: r.deep_link ? String(r.deep_link) : null,
      status: String(r.status),
      onesignalId: r.onesignal_id ? String(r.onesignal_id) : null,
      error: r.error ? String(r.error) : null,
      createdBy: String(r.created_by || ""),
      createdAt: iso(r.created_at) || "", sentAt: iso(r.sent_at),
    };
  }
  async listNotifications(): Promise<NotificationRecord[]> {
    const r = await this.pool.query(`SELECT * FROM ${S}.notifications ORDER BY created_at DESC LIMIT 200`);
    return r.rows.map((row) => this.toNotification(row));
  }
  async getNotification(id: string): Promise<NotificationRecord | null> {
    const r = await this.pool.query(`SELECT * FROM ${S}.notifications WHERE id = $1`, [id])
      .catch(() => ({ rows: [] as Record<string, unknown>[] }));
    return r.rows[0] ? this.toNotification(r.rows[0]) : null;
  }
  async markNotification(id: string, status: string, onesignalId: string | null, error: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE ${S}.notifications SET status = $2, onesignal_id = $3, error = $4,
         sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END
       WHERE id = $1`,
      [id, status, onesignalId, error]
    ).catch(() => undefined);
  }

  async listContentControls(): Promise<ContentControl[]> {
    const r = await this.pool.query(`SELECT * FROM ${S}.content_controls ORDER BY created_at DESC`);
    return r.rows.map((row) => ({
      id: String(row.id), kind: String(row.kind), titleId: String(row.title_id),
      titleName: String(row.title_name || ""), note: row.note ? String(row.note) : null,
      active: Boolean(row.active), createdAt: iso(row.created_at) || "",
    }));
  }
  async upsertContentControl(kind: string, titleId: string, titleName: string, note: string | null): Promise<ContentControl> {
    const r = await this.pool.query(
      `INSERT INTO ${S}.content_controls (kind, title_id, title_name, note) VALUES ($1, $2, $3, $4)
       ON CONFLICT (kind, title_id) DO UPDATE SET title_name = EXCLUDED.title_name,
         note = EXCLUDED.note, active = true
       RETURNING *`,
      [kind, titleId, titleName, note]
    );
    const row = r.rows[0];
    return {
      id: String(row.id), kind: String(row.kind), titleId: String(row.title_id),
      titleName: String(row.title_name || ""), note: row.note ? String(row.note) : null,
      active: Boolean(row.active), createdAt: iso(row.created_at) || "",
    };
  }
  async deleteContentControl(id: string): Promise<boolean> {
    const r = await this.pool.query(`DELETE FROM ${S}.content_controls WHERE id = $1`, [id])
      .catch(() => ({ rowCount: 0 }));
    return (r.rowCount || 0) > 0;
  }

  async getConfig(key: string): Promise<Record<string, unknown> | null> {
    const r = await this.pool.query(`SELECT value FROM ${S}.app_config WHERE key = $1`, [key]);
    return r.rows[0] ? (r.rows[0].value as Record<string, unknown>) : null;
  }
  async setConfig(key: string, value: Record<string, unknown>, actor: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${S}.app_config (key, value, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(value), actor]
    );
  }

  async listPromos(): Promise<PromoCode[]> {
    const r = await this.pool.query(`SELECT * FROM ${S}.promo_codes ORDER BY created_at DESC`);
    return r.rows.map((row) => ({
      id: String(row.id), code: String(row.code), percentOff: Number(row.percent_off),
      maxUses: row.max_uses === null ? null : Number(row.max_uses), uses: Number(row.uses),
      expiresAt: iso(row.expires_at), active: Boolean(row.active),
      createdAt: iso(row.created_at) || "",
    }));
  }
  async createPromo(code: string, percentOff: number, maxUses: number | null, expiresAt: string | null): Promise<PromoCode> {
    try {
      const r = await this.pool.query(
        `INSERT INTO ${S}.promo_codes (code, percent_off, max_uses, expires_at) VALUES ($1, $2, $3, $4) RETURNING *`,
        [code.toUpperCase(), percentOff, maxUses, expiresAt]
      );
      const row = r.rows[0];
      return {
        id: String(row.id), code: String(row.code), percentOff: Number(row.percent_off),
        maxUses: row.max_uses === null ? null : Number(row.max_uses), uses: Number(row.uses),
        expiresAt: iso(row.expires_at), active: Boolean(row.active),
        createdAt: iso(row.created_at) || "",
      };
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new Error("code_taken");
      throw err;
    }
  }
  async setPromoActive(id: string, active: boolean): Promise<void> {
    await this.pool.query(`UPDATE ${S}.promo_codes SET active = $2 WHERE id = $1`, [id, active])
      .catch(() => undefined);
  }
  async growthCounts(): Promise<{ referrals: number; shares: number; promoRedemptions: number }> {
    const r = await this.pool.query(`
      SELECT (SELECT count(*) FROM ${S}.referrals) AS referrals,
             (SELECT count(*) FROM ${S}.analytics_events WHERE kind = 'share') AS shares,
             (SELECT COALESCE(sum(uses), 0) FROM ${S}.promo_codes) AS redemptions`);
    const row = r.rows[0];
    return {
      referrals: Number(row.referrals), shares: Number(row.shares),
      promoRedemptions: Number(row.redemptions),
    };
  }

  async recordEvent(kind: string, userId: string | null, titleId: string | null, titleName: string | null, query: string | null, appVersion: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${S}.analytics_events (kind, user_id, title_id, title_name, query, app_version)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [kind, userId, titleId, titleName, query, appVersion]
    ).catch(() => undefined);
  }
  async analytics(): Promise<AnalyticsSummary> {
    const [watched, searches, counts, shared, retention] = await Promise.all([
      this.pool.query(
        `SELECT title_id, max(title_name) AS title_name, count(*) AS views
         FROM ${S}.analytics_events WHERE kind = 'watch' AND title_id IS NOT NULL
         GROUP BY title_id ORDER BY views DESC LIMIT 20`),
      this.pool.query(
        `SELECT query, count(*) AS searches FROM ${S}.analytics_events
         WHERE kind = 'search' AND query IS NOT NULL AND query <> ''
         GROUP BY query ORDER BY searches DESC LIMIT 20`),
      this.pool.query(`
        SELECT count(*) FILTER (WHERE kind = 'download') AS downloads,
               count(*) FILTER (WHERE kind = 'share') AS shares,
               count(*) FILTER (WHERE kind = 'open' AND created_at > now() - interval '7 days') AS opens7d,
               count(*) AS total
        FROM ${S}.analytics_events`),
      this.pool.query(
        `SELECT title_id, max(title_name) AS title_name, count(*) AS shares
         FROM ${S}.analytics_events WHERE kind = 'share' AND title_id IS NOT NULL
         GROUP BY title_id ORDER BY shares DESC LIMIT 20`),
      this.pool.query(`
        SELECT count(*) FILTER (WHERE last_seen_at > created_at + interval '1 day') AS d1,
               count(*) FILTER (WHERE last_seen_at > created_at + interval '7 days') AS d7,
               count(*) FILTER (WHERE last_seen_at > created_at + interval '30 days') AS d30
        FROM ${S}.app_users`),
    ]);
    const c = counts.rows[0];
    return {
      mostWatched: watched.rows.map((row) => ({
        titleId: String(row.title_id),
        titleName: String(row.title_name || row.title_id),
        views: Number(row.views),
      })),
      topSearches: searches.rows.map((row) => ({ query: String(row.query), searches: Number(row.searches) })),
      topShared: shared.rows.map((row) => ({
        titleId: String(row.title_id), titleName: String(row.title_name || row.title_id),
        shares: Number(row.shares),
      })),
      retention: {
        day1: Number(retention.rows[0].d1), day7: Number(retention.rows[0].d7),
        day30: Number(retention.rows[0].d30),
      },
      downloads: Number(c.downloads), shares: Number(c.shares),
      opens7d: Number(c.opens7d), totalEvents: Number(c.total),
    };
  }
  async recentEvents(minutes: number): Promise<RecentEvent[]> {
    const r = await this.pool.query(
      `SELECT kind, user_id, title_id, title_name, query, app_version, created_at
       FROM ${S}.analytics_events WHERE created_at > now() - ($1 || ' minutes')::interval
       ORDER BY created_at DESC LIMIT 200`, [String(minutes)]);
    return r.rows.map((row) => ({
      kind: String(row.kind), userId: row.user_id ? String(row.user_id) : null,
      titleId: row.title_id ? String(row.title_id) : null,
      titleName: row.title_name ? String(row.title_name) : null,
      query: row.query ? String(row.query) : null,
      appVersion: row.app_version ? String(row.app_version) : null,
      createdAt: iso(row.created_at) || "",
    }));
  }
  async recordCrash(appVersion: string | null, platform: string | null, message: string, stack: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${S}.crash_reports (app_version, platform, message, stack) VALUES ($1, $2, $3, $4)`,
      [appVersion, platform, message, stack]
    ).catch(() => undefined);
  }
  async listCrashes(): Promise<CrashReport[]> {
    const r = await this.pool.query(`SELECT * FROM ${S}.crash_reports ORDER BY created_at DESC LIMIT 100`);
    return r.rows.map((row) => ({
      id: String(row.id),
      appVersion: row.app_version ? String(row.app_version) : null,
      platform: row.platform ? String(row.platform) : null,
      message: String(row.message), stack: row.stack ? String(row.stack) : null,
      createdAt: iso(row.created_at) || "",
    }));
  }

  async audit(actor: string, action: string, detail: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${S}.audit_log (actor, action, detail) VALUES ($1, $2, $3)`,
      [actor, action, detail]
    ).catch(() => undefined);
  }
  async listAudit(): Promise<AuditEntry[]> {
    const r = await this.pool.query(`SELECT * FROM ${S}.audit_log ORDER BY created_at DESC LIMIT 200`);
    return r.rows.map((row) => ({
      id: String(row.id), actor: String(row.actor), action: String(row.action),
      detail: String(row.detail || ""), createdAt: iso(row.created_at) || "",
    }));
  }

  async overview(): Promise<OverviewStats> {
    const [stats, versions] = await Promise.all([
      this.pool.query(`
        SELECT
          (SELECT count(*) FROM ${S}.app_users) AS total_users,
          (SELECT count(*) FROM ${S}.app_users WHERE last_seen_at > now() - interval '7 days') AS active7d,
          (SELECT count(*) FROM ${S}.app_users WHERE plan = 'premium' AND (premium_until IS NULL OR premium_until > now())) AS premium,
          (SELECT count(*) FROM ${S}.app_users WHERE banned) AS banned,
          (SELECT COALESCE(sum(amount), 0) FROM ${S}.app_payments WHERE status = 'success') AS revenue,
          (SELECT COALESCE(sum(amount), 0) FROM ${S}.app_payments WHERE status = 'success' AND created_at > now() - interval '30 days') AS revenue30d,
          (SELECT count(*) FROM ${S}.app_payments WHERE status = 'success') AS pay_ok,
          (SELECT count(*) FROM ${S}.app_payments WHERE status = 'failed') AS pay_failed,
          (SELECT count(*) FROM ${S}.app_users WHERE created_at > now() - interval '7 days') AS signups7d,
          (SELECT count(*) FROM ${S}.app_users WHERE plan = 'premium' AND premium_until > now() AND premium_until < now() + interval '7 days') AS expiring7d`),
      this.pool.query(
        `SELECT app_version, count(*) AS users FROM ${S}.app_users
         WHERE app_version IS NOT NULL GROUP BY app_version ORDER BY users DESC`),
    ]);
    const row = stats.rows[0];
    return {
      totalUsers: Number(row.total_users), activeUsers7d: Number(row.active7d),
      premiumUsers: Number(row.premium), bannedUsers: Number(row.banned),
      revenueKes: Number(row.revenue), revenue30dKes: Number(row.revenue30d),
      paymentsSuccess: Number(row.pay_ok), paymentsFailed: Number(row.pay_failed),
      appVersions: versions.rows.map((v) => ({ version: String(v.app_version), users: Number(v.users) })),
      signups7d: Number(row.signups7d), premiumExpiring7d: Number(row.expiring7d),
    };
  }

  // Read-only view of the live Cinemax API customers (cinemax_api schema in
  // the same Neon database). Keys are masked — never shown in full here.
  async apiCustomers(): Promise<ApiCustomer[] | null> {
    try {
      const users = await this.pool.query(
        `SELECT u.id, u.name, u.email, u.is_admin, u.created_at,
                COALESCE((SELECT count FROM cinemax_api.usage_daily d
                          WHERE d.user_id = u.id AND d.day = CURRENT_DATE), 0) AS usage_today,
                COALESCE((SELECT sum(count) FROM cinemax_api.usage_daily d
                          WHERE d.user_id = u.id), 0) AS usage_total
         FROM cinemax_api.users u ORDER BY u.created_at`);
      const keys = await this.pool.query(
        `SELECT user_id, api_key, plan, status, expires_at FROM cinemax_api.api_keys ORDER BY created_at`);
      const keysByUser = new Map<string, ApiCustomer["keys"]>();
      for (const k of keys.rows) {
        const list = keysByUser.get(String(k.user_id)) || [];
        list.push({
          plan: String(k.plan), status: String(k.status),
          maskedKey: maskApiKey(String(k.api_key)), expiresAt: iso(k.expires_at),
        });
        keysByUser.set(String(k.user_id), list);
      }
      return users.rows.map((u) => ({
        id: String(u.id), name: String(u.name), email: String(u.email),
        isAdmin: Boolean(u.is_admin), createdAt: iso(u.created_at) || "",
        keys: keysByUser.get(String(u.id)) || [],
        usageToday: Number(u.usage_today), usageTotal: Number(u.usage_total),
      }));
    } catch {
      return null; // cinemax_api schema not in this database
    }
  }
}
