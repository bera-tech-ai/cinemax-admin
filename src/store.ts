"use strict";

// Data layer for Cinemax Admin.
//
// Two implementations behind one interface:
//  - PgStore     — Neon Postgres, isolated `cinemax_admin` schema (same
//                  pattern as the live `cinemax_api` schema). Also reads the
//                  `cinemax_api` schema read-only for the API-customers page.
//  - MemoryStore — no DATABASE_URL: everything works locally / in tests,
//                  data resets on restart, sections show honest empty states.
//
// The app accounts / premium / payments tables live here so the dashboard has
// real tables to read the day accounts launch in the app. Until then they are
// simply empty — the UI says so instead of inventing numbers.

export interface AdminUser {
  id: string;
  email: string;
  passwordHash: string;
  role: "owner" | "admin" | "viewer";
  otpSecret: string | null;
  otpEnabled: boolean;
  createdAt: string;
}

export interface AppUser {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  plan: string; // 'free' | 'premium'
  premiumUntil: string | null;
  banned: boolean;
  appVersion: string | null;
  platform: string | null;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface AppPayment {
  id: string;
  userId: string;
  userEmail: string;
  amount: number; // KES
  phone: string;
  reference: string | null;
  checkoutId: string | null;
  status: string; // pending | success | failed | refunded
  plan: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationRecord {
  id: string;
  title: string;
  body: string;
  audience: string; // all | premium | user
  targetUserId: string | null;
  deepLink: string | null;
  status: string; // draft | sent | failed
  onesignalId: string | null;
  error: string | null;
  createdBy: string;
  createdAt: string;
  sentAt: string | null;
}

export interface ContentControl {
  id: string;
  kind: string; // feature | pin_drama | hide
  titleId: string;
  titleName: string;
  note: string | null;
  active: boolean;
  createdAt: string;
}

export interface PromoCode {
  id: string;
  code: string;
  percentOff: number;
  maxUses: number | null;
  uses: number;
  expiresAt: string | null;
  active: boolean;
  createdAt: string;
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  detail: string;
  createdAt: string;
}

export interface CrashReport {
  id: string;
  appVersion: string | null;
  platform: string | null;
  message: string;
  stack: string | null;
  createdAt: string;
}

export interface OverviewStats {
  totalUsers: number;
  activeUsers7d: number;
  premiumUsers: number;
  bannedUsers: number;
  revenueKes: number;
  revenue30dKes: number;
  paymentsSuccess: number;
  paymentsFailed: number;
  appVersions: { version: string; users: number }[];
  signups7d: number;
  premiumExpiring7d: number;
}

export interface AnalyticsSummary {
  mostWatched: { titleId: string; titleName: string; views: number }[];
  topSearches: { query: string; searches: number }[];
  downloads: number;
  shares: number;
  opens7d: number;
  totalEvents: number;
  topShared: { titleId: string; titleName: string; shares: number }[];
  retention: { day1: number; day7: number; day30: number };
}

export interface RecentEvent {
  kind: string;
  userId: string | null;
  titleId: string | null;
  titleName: string | null;
  query: string | null;
  appVersion: string | null;
  createdAt: string;
}

export interface ApiCustomer {
  id: string;
  name: string;
  email: string;
  isAdmin: boolean;
  createdAt: string;
  keys: { plan: string; status: string; maskedKey: string; expiresAt: string | null }[];
  usageToday: number;
  usageTotal: number;
}

export interface Store {
  kind: "postgres" | "memory";
  init(): Promise<void>;

  // Admins / roles
  getAdminByEmail(email: string): Promise<AdminUser | null>;
  upsertAdmin(email: string, passwordHash: string, role: AdminUser["role"]): Promise<AdminUser>;
  listAdmins(): Promise<AdminUser[]>;
  setAdminOtp(email: string, secret: string | null, enabled: boolean): Promise<void>;
  setAdminRole(email: string, role: AdminUser["role"]): Promise<void>;

  // App accounts (launch with the next app update; empty until then)
  createAppUser(email: string, name: string, passwordHash: string): Promise<AppUser>;
  getAppUserByEmail(email: string): Promise<AppUser | null>;
  getAppUserById(id: string): Promise<AppUser | null>;
  listAppUsers(query: string, plan: string): Promise<AppUser[]>;
  grantPremium(userId: string, days: number): Promise<AppUser | null>;
  revokePremium(userId: string): Promise<AppUser | null>;
  setBanned(userId: string, banned: boolean): Promise<AppUser | null>;
  touchAppUser(userId: string, appVersion: string | null, platform: string | null): Promise<void>;

  // Money
  createPayment(p: Omit<AppPayment, "id" | "createdAt" | "updatedAt" | "userEmail">): Promise<AppPayment>;
  listPayments(status: string): Promise<AppPayment[]>;
  getPayment(id: string): Promise<AppPayment | null>;
  setPaymentStatus(id: string, status: string, reference?: string | null): Promise<AppPayment | null>;

  // Notifications
  createNotification(n: Omit<NotificationRecord, "id" | "createdAt" | "sentAt" | "onesignalId" | "error" | "status">): Promise<NotificationRecord>;
  listNotifications(): Promise<NotificationRecord[]>;
  getNotification(id: string): Promise<NotificationRecord | null>;
  markNotification(id: string, status: string, onesignalId: string | null, error: string | null): Promise<void>;

  // Content controls
  listContentControls(): Promise<ContentControl[]>;
  upsertContentControl(kind: string, titleId: string, titleName: string, note: string | null): Promise<ContentControl>;
  deleteContentControl(id: string): Promise<boolean>;

  // App control config (update popup, maintenance, force update)
  getConfig(key: string): Promise<Record<string, unknown> | null>;
  setConfig(key: string, value: Record<string, unknown>, actor: string): Promise<void>;

  // Growth
  listPromos(): Promise<PromoCode[]>;
  createPromo(code: string, percentOff: number, maxUses: number | null, expiresAt: string | null): Promise<PromoCode>;
  setPromoActive(id: string, active: boolean): Promise<void>;
  growthCounts(): Promise<{ referrals: number; shares: number; promoRedemptions: number }>;

  // Analytics + crashes (ingested from the app once it reports them)
  recordEvent(kind: string, userId: string | null, titleId: string | null, titleName: string | null, query: string | null, appVersion: string | null): Promise<void>;
  analytics(): Promise<AnalyticsSummary>;
  recentEvents(minutes: number): Promise<RecentEvent[]>;
  recordCrash(appVersion: string | null, platform: string | null, message: string, stack: string | null): Promise<void>;
  listCrashes(): Promise<CrashReport[]>;

  // System
  audit(actor: string, action: string, detail: string): Promise<void>;
  listAudit(): Promise<AuditEntry[]>;
  overview(): Promise<OverviewStats>;

  // Cinemax API customers (read-only from cinemax_api schema; null = no DB)
  apiCustomers(): Promise<ApiCustomer[] | null>;
}

export function isPremiumActive(u: AppUser): boolean {
  return u.plan === "premium" && (!u.premiumUntil || new Date(u.premiumUntil).getTime() > Date.now());
}

export function publicAppUser(u: AppUser): Record<string, unknown> {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    plan: isPremiumActive(u) ? "premium" : "free",
    premiumUntil: u.premiumUntil,
    banned: u.banned,
    appVersion: u.appVersion,
    platform: u.platform,
    createdAt: u.createdAt,
    lastSeenAt: u.lastSeenAt,
  };
}

export function maskApiKey(key: string): string {
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}
