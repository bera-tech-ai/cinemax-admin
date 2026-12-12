"use strict";
import { randomUUID } from "node:crypto";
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
  isPremiumActive,
} from "./store";

// In-memory store used when DATABASE_URL is not set (local dev + tests).
// Data resets on restart. This is deliberate: the dashboard must build, run
// and test honestly before Bera pastes his Neon DATABASE_URL into Vercel.
export class MemoryStore implements Store {
  kind: "memory" = "memory";
  private admins: AdminUser[] = [];
  private users: AppUser[] = [];
  private payments: AppPayment[] = [];
  private notifications: NotificationRecord[] = [];
  private content: ContentControl[] = [];
  private promos: PromoCode[] = [];
  private auditLog: AuditEntry[] = [];
  private crashes: CrashReport[] = [];
  private configs = new Map<string, Record<string, unknown>>();
  private events: {
    kind: string; userId: string | null; titleId: string | null;
    titleName: string | null; query: string | null; appVersion: string | null; createdAt: number;
  }[] = [];

  async init(): Promise<void> { /* nothing to create */ }

  async getAdminByEmail(email: string): Promise<AdminUser | null> {
    return this.admins.find((a) => a.email === email.toLowerCase()) || null;
  }
  async upsertAdmin(email: string, passwordHash: string, role: AdminUser["role"]): Promise<AdminUser> {
    const existing = await this.getAdminByEmail(email);
    if (existing) {
      existing.passwordHash = passwordHash;
      if (role === "owner") existing.role = "owner";
      return existing;
    }
    const admin: AdminUser = {
      id: randomUUID(), email: email.toLowerCase(), passwordHash, role,
      otpSecret: null, otpEnabled: false, createdAt: new Date().toISOString(),
    };
    this.admins.push(admin);
    return admin;
  }
  async listAdmins(): Promise<AdminUser[]> { return [...this.admins]; }
  async setAdminOtp(email: string, secret: string | null, enabled: boolean): Promise<void> {
    const a = await this.getAdminByEmail(email);
    if (a) { a.otpSecret = secret; a.otpEnabled = enabled; }
  }
  async setAdminRole(email: string, role: AdminUser["role"]): Promise<void> {
    const a = await this.getAdminByEmail(email);
    if (a) a.role = role;
  }

  async createAppUser(email: string, name: string, passwordHash: string): Promise<AppUser> {
    if (await this.getAppUserByEmail(email)) throw new Error("email_taken");
    const user: AppUser = {
      id: randomUUID(), email: email.toLowerCase(), name, passwordHash,
      plan: "free", premiumUntil: null, banned: false,
      appVersion: null, platform: null,
      createdAt: new Date().toISOString(), lastSeenAt: null,
    };
    this.users.push(user);
    return user;
  }
  async getAppUserByEmail(email: string): Promise<AppUser | null> {
    return this.users.find((u) => u.email === email.toLowerCase()) || null;
  }
  async getAppUserById(id: string): Promise<AppUser | null> {
    return this.users.find((u) => u.id === id) || null;
  }
  async listAppUsers(query: string, plan: string): Promise<AppUser[]> {
    const q = query.toLowerCase();
    return this.users.filter((u) => {
      if (q && !u.email.includes(q) && !u.name.toLowerCase().includes(q)) return false;
      if (plan === "premium" && !isPremiumActive(u)) return false;
      if (plan === "free" && isPremiumActive(u)) return false;
      if (plan === "banned" && !u.banned) return false;
      return true;
    });
  }
  async grantPremium(userId: string, days: number): Promise<AppUser | null> {
    const u = await this.getAppUserById(userId);
    if (!u) return null;
    const base = u.premiumUntil && new Date(u.premiumUntil).getTime() > Date.now()
      ? new Date(u.premiumUntil).getTime() : Date.now();
    u.plan = "premium";
    u.premiumUntil = new Date(base + days * 24 * 3600 * 1000).toISOString();
    return u;
  }
  async revokePremium(userId: string): Promise<AppUser | null> {
    const u = await this.getAppUserById(userId);
    if (!u) return null;
    u.plan = "free";
    u.premiumUntil = null;
    return u;
  }
  async setBanned(userId: string, banned: boolean): Promise<AppUser | null> {
    const u = await this.getAppUserById(userId);
    if (!u) return null;
    u.banned = banned;
    return u;
  }
  async touchAppUser(userId: string, appVersion: string | null, platform: string | null): Promise<void> {
    const u = await this.getAppUserById(userId);
    if (!u) return;
    u.lastSeenAt = new Date().toISOString();
    if (appVersion) u.appVersion = appVersion;
    if (platform) u.platform = platform;
  }

  async createPayment(p: Omit<AppPayment, "id" | "createdAt" | "updatedAt" | "userEmail">): Promise<AppPayment> {
    const user = await this.getAppUserById(p.userId);
    const payment: AppPayment = {
      ...p, id: randomUUID(), userEmail: user ? user.email : "",
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    this.payments.push(payment);
    return payment;
  }
  async listPayments(status: string): Promise<AppPayment[]> {
    return this.payments
      .filter((p) => !status || p.status === status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async getPayment(id: string): Promise<AppPayment | null> {
    return this.payments.find((p) => p.id === id) || null;
  }
  async setPaymentStatus(id: string, status: string, reference?: string | null): Promise<AppPayment | null> {
    const p = await this.getPayment(id);
    if (!p) return null;
    p.status = status;
    if (reference) p.reference = reference;
    p.updatedAt = new Date().toISOString();
    return p;
  }

  async createNotification(n: Omit<NotificationRecord, "id" | "createdAt" | "sentAt" | "onesignalId" | "error" | "status">): Promise<NotificationRecord> {
    const record: NotificationRecord = {
      ...n, id: randomUUID(), status: "draft", onesignalId: null, error: null,
      createdAt: new Date().toISOString(), sentAt: null,
    };
    this.notifications.push(record);
    return record;
  }
  async listNotifications(): Promise<NotificationRecord[]> {
    return [...this.notifications].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async getNotification(id: string): Promise<NotificationRecord | null> {
    return this.notifications.find((n) => n.id === id) || null;
  }
  async markNotification(id: string, status: string, onesignalId: string | null, error: string | null): Promise<void> {
    const n = await this.getNotification(id);
    if (!n) return;
    n.status = status;
    n.onesignalId = onesignalId;
    n.error = error;
    n.sentAt = status === "sent" ? new Date().toISOString() : n.sentAt;
  }

  async listContentControls(): Promise<ContentControl[]> { return [...this.content]; }
  async upsertContentControl(kind: string, titleId: string, titleName: string, note: string | null): Promise<ContentControl> {
    const existing = this.content.find((c) => c.kind === kind && c.titleId === titleId);
    if (existing) {
      existing.titleName = titleName; existing.note = note; existing.active = true;
      return existing;
    }
    const control: ContentControl = {
      id: randomUUID(), kind, titleId, titleName, note, active: true,
      createdAt: new Date().toISOString(),
    };
    this.content.push(control);
    return control;
  }
  async deleteContentControl(id: string): Promise<boolean> {
    const before = this.content.length;
    this.content = this.content.filter((c) => c.id !== id);
    return this.content.length < before;
  }

  async getConfig(key: string): Promise<Record<string, unknown> | null> {
    return this.configs.get(key) || null;
  }
  async setConfig(key: string, value: Record<string, unknown>): Promise<void> {
    this.configs.set(key, value);
  }

  async listPromos(): Promise<PromoCode[]> { return [...this.promos]; }
  async createPromo(code: string, percentOff: number, maxUses: number | null, expiresAt: string | null): Promise<PromoCode> {
    if (this.promos.some((p) => p.code === code.toUpperCase())) throw new Error("code_taken");
    const promo: PromoCode = {
      id: randomUUID(), code: code.toUpperCase(), percentOff, maxUses,
      uses: 0, expiresAt, active: true, createdAt: new Date().toISOString(),
    };
    this.promos.push(promo);
    return promo;
  }
  async setPromoActive(id: string, active: boolean): Promise<void> {
    const p = this.promos.find((x) => x.id === id);
    if (p) p.active = active;
  }
  async growthCounts(): Promise<{ referrals: number; shares: number; promoRedemptions: number }> {
    return {
      referrals: 0,
      shares: this.events.filter((e) => e.kind === "share").length,
      promoRedemptions: this.promos.reduce((sum, p) => sum + p.uses, 0),
    };
  }

  async recordEvent(kind: string, userId: string | null, titleId: string | null, titleName: string | null, query: string | null, appVersion: string | null): Promise<void> {
    this.events.push({ kind, userId, titleId, titleName, query, appVersion, createdAt: Date.now() });
  }
  async analytics(): Promise<AnalyticsSummary> {
    const watched = new Map<string, { titleId: string; titleName: string; views: number }>();
    const searches = new Map<string, number>();
    for (const e of this.events) {
      if (e.kind === "watch" && e.titleId) {
        const row = watched.get(e.titleId) || { titleId: e.titleId, titleName: e.titleName || e.titleId, views: 0 };
        row.views += 1;
        watched.set(e.titleId, row);
      }
      if (e.kind === "search" && e.query) searches.set(e.query, (searches.get(e.query) || 0) + 1);
    }
    const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
    return {
      mostWatched: [...watched.values()].sort((a, b) => b.views - a.views).slice(0, 20),
      topSearches: [...searches.entries()].map(([query, count]) => ({ query, searches: count }))
        .sort((a, b) => b.searches - a.searches).slice(0, 20),
      topShared: (() => {
        const m = new Map<string, { titleId: string; titleName: string; shares: number }>();
        for (const e of this.events) if (e.kind === "share" && e.titleId) {
          const r = m.get(e.titleId) || { titleId: e.titleId, titleName: e.titleName || e.titleId, shares: 0 };
          r.shares += 1; m.set(e.titleId, r);
        }
        return [...m.values()].sort((a, b) => b.shares - a.shares).slice(0, 20);
      })(),
      retention: {
        day1: this.users.filter((u) => u.lastSeenAt && Date.now() - new Date(u.createdAt).getTime() > 864e5 && new Date(u.lastSeenAt).getTime() - new Date(u.createdAt).getTime() > 864e5).length,
        day7: this.users.filter((u) => u.lastSeenAt && new Date(u.lastSeenAt).getTime() - new Date(u.createdAt).getTime() > 7 * 864e5).length,
        day30: this.users.filter((u) => u.lastSeenAt && new Date(u.lastSeenAt).getTime() - new Date(u.createdAt).getTime() > 30 * 864e5).length,
      },
      downloads: this.events.filter((e) => e.kind === "download").length,
      shares: this.events.filter((e) => e.kind === "share").length,
      opens7d: this.events.filter((e) => e.kind === "open" && e.createdAt > weekAgo).length,
      totalEvents: this.events.length,
    };
  }
  async recentEvents(minutes: number): Promise<RecentEvent[]> {
    const since = Date.now() - minutes * 60000;
    return this.events.filter((e) => e.createdAt > since)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 200)
      .map((e) => ({ kind: e.kind, userId: e.userId, titleId: e.titleId, titleName: e.titleName,
        query: e.query, appVersion: e.appVersion, createdAt: new Date(e.createdAt).toISOString() }));
  }
  async recordCrash(appVersion: string | null, platform: string | null, message: string, stack: string | null): Promise<void> {
    this.crashes.push({
      id: randomUUID(), appVersion, platform, message, stack,
      createdAt: new Date().toISOString(),
    });
  }
  async listCrashes(): Promise<CrashReport[]> {
    return [...this.crashes].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
  }

  async audit(actor: string, action: string, detail: string): Promise<void> {
    this.auditLog.push({ id: randomUUID(), actor, action, detail, createdAt: new Date().toISOString() });
  }
  async listAudit(): Promise<AuditEntry[]> {
    return [...this.auditLog].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200);
  }

  async overview(): Promise<OverviewStats> {
    const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
    const monthAgo = Date.now() - 30 * 24 * 3600 * 1000;
    const success = this.payments.filter((p) => p.status === "success");
    const versions = new Map<string, number>();
    for (const u of this.users) {
      if (u.appVersion) versions.set(u.appVersion, (versions.get(u.appVersion) || 0) + 1);
    }
    return {
      totalUsers: this.users.length,
      activeUsers7d: this.users.filter((u) => u.lastSeenAt && new Date(u.lastSeenAt).getTime() > weekAgo).length,
      premiumUsers: this.users.filter(isPremiumActive).length,
      bannedUsers: this.users.filter((u) => u.banned).length,
      revenueKes: success.reduce((s, p) => s + p.amount, 0),
      revenue30dKes: success.filter((p) => new Date(p.createdAt).getTime() > monthAgo).reduce((s, p) => s + p.amount, 0),
      paymentsSuccess: success.length,
      paymentsFailed: this.payments.filter((p) => p.status === "failed").length,
      appVersions: [...versions.entries()].map(([version, users]) => ({ version, users }))
        .sort((a, b) => b.users - a.users),
      signups7d: this.users.filter((u) => new Date(u.createdAt).getTime() > weekAgo).length,
      premiumExpiring7d: this.users.filter((u) => isPremiumActive(u) && u.premiumUntil &&
        new Date(u.premiumUntil).getTime() < Date.now() + 7 * 864e5).length,
    };
  }

  async apiCustomers(): Promise<ApiCustomer[] | null> {
    return null; // needs the real Neon DB (cinemax_api schema)
  }
}
