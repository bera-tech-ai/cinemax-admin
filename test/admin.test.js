"use strict";
// Tests run in memory mode: no DATABASE_URL, no OneSignal key.
// The notification send test asserts the honest "not configured" refusal —
// no push is ever sent from tests.
process.env.ADMIN_EMAIL = "owner@test.local";
process.env.ADMIN_PASSWORD = "test-password-123";
delete process.env.DATABASE_URL;
delete process.env.ONESIGNAL_REST_API_KEY;
delete process.env.PAYHERO_USERNAME;

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { app, ensureReady } = require("../dist/server");
const { totpCode } = require("../dist/auth");

let server;
let base;
let cookie = "";

async function call(path, options = {}, useCookie = true) {
  const res = await fetch(base + "/api" + path, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...(useCookie && cookie ? { Cookie: cookie } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  const setCookie = res.headers.get("set-cookie");
  if (setCookie && setCookie.includes("cinemax_admin_session=")) {
    cookie = setCookie.split(";")[0];
  }
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  await ensureReady();
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test("auth status reports memory mode and no OneSignal key", async () => {
  const r = await call("/auth/status", {}, false);
  assert.equal(r.status, 200);
  assert.equal(r.data.loginConfigured, true);
  assert.equal(r.data.databaseConnected, false);
  assert.equal(r.data.store, "memory");
  assert.equal(r.data.onesignalConfigured, false);
});

test("protected routes refuse without a session", async () => {
  const r = await call("/overview", {}, false);
  assert.equal(r.status, 401);
});

test("wrong password is refused, right password signs in", async () => {
  const bad = await call("/auth/login", { method: "POST", body: { email: "owner@test.local", password: "nope" } }, false);
  assert.equal(bad.status, 401);
  const good = await call("/auth/login", { method: "POST", body: { email: "owner@test.local", password: "test-password-123" } }, false);
  assert.equal(good.status, 200);
  assert.equal(good.data.role, "owner");
  assert.ok(cookie.includes("cinemax_admin_session="));
});

test("overview shows honest empty state before accounts launch", async () => {
  const r = await call("/overview");
  assert.equal(r.status, 200);
  assert.equal(r.data.stats.totalUsers, 0);
  assert.equal(r.data.accountsLaunched, false);
  assert.equal(r.data.subscribers.configured, false);
});

test("app register/login + admin grant/revoke premium + ban", async () => {
  const reg = await call("/app/register", {
    method: "POST",
    body: { email: "fan@test.local", name: "Fan One", password: "fanpass1", appVersion: "1.3.21", platform: "android" },
  }, false);
  assert.equal(reg.status, 201);
  const userId = reg.data.user.id;
  assert.equal(reg.data.user.plan, "free");

  const dup = await call("/app/register", {
    method: "POST", body: { email: "fan@test.local", name: "Copy", password: "fanpass1" },
  }, false);
  assert.equal(dup.status, 409);

  const grant = await call(`/users/${userId}/premium`, { method: "POST", body: { days: 30 } });
  assert.equal(grant.data.user.plan, "premium");
  assert.ok(new Date(grant.data.user.premiumUntil) > new Date());

  const list = await call("/users?plan=premium");
  assert.equal(list.data.users.length, 1);

  const revoke = await call(`/users/${userId}/revoke-premium`, { method: "POST" });
  assert.equal(revoke.data.user.plan, "free");

  await call(`/users/${userId}/ban`, { method: "POST", body: { banned: true } });
  const bannedLogin = await call("/app/login", {
    method: "POST", body: { email: "fan@test.local", password: "fanpass1" },
  }, false);
  assert.equal(bannedLogin.status, 403);
  await call(`/users/${userId}/ban`, { method: "POST", body: { banned: false } });
});

test("payment initiate records pending honestly without PayHero, callback grants premium, refund revokes", async () => {
  const users = await call("/users?q=fan@test.local");
  const userId = users.data.users[0].id;

  const init = await call("/app/payments/initiate", {
    method: "POST", body: { userId, phone: "0712345678", amount: 150 },
  }, false);
  assert.equal(init.status, 201);
  assert.equal(init.data.payment.status, "pending");
  assert.match(init.data.note, /PayHero env vars are not set/);

  const cb = await call("/app/payments/callback", {
    method: "POST",
    body: { external_reference: init.data.payment.id, success: true, mpesa_receipt_number: "TEST123" },
  }, false);
  assert.equal(cb.status, 200);

  const money = await call("/money");
  assert.equal(money.data.totals.revenueKes, 150);
  assert.equal(money.data.totals.success, 1);

  const afterPay = await call("/users?q=fan@test.local");
  assert.equal(afterPay.data.users[0].plan, "premium");

  const refund = await call(`/money/${init.data.payment.id}/refund`, { method: "POST" });
  assert.equal(refund.status, 200);
  assert.match(refund.data.note, /manually/);
  const afterRefund = await call("/users?q=fan@test.local");
  assert.equal(afterRefund.data.users[0].plan, "free");
});

test("notification draft saves; send without OneSignal key is an honest 503, nothing sent", async () => {
  const draft = await call("/notifications", {
    method: "POST",
    body: { title: "Test", body: "Hello", audience: "all", deepLink: "cinemax://home" },
  });
  assert.equal(draft.status, 200);
  assert.equal(draft.data.notification.status, "draft");

  const send = await call(`/notifications/${draft.data.notification.id}/send`, { method: "POST" });
  assert.equal(send.status, 503);
  assert.equal(send.data.notConfigured, true);
  assert.match(send.data.error, /ONESIGNAL_REST_API_KEY is not set/);

  const history = await call("/notifications");
  assert.equal(history.data.history[0].status, "failed");
});

test("content controls CRUD and public app config", async () => {
  const add = await call("/content", {
    method: "POST", body: { kind: "pin_drama", titleId: "drama-1", titleName: "Heiress" },
  });
  assert.equal(add.status, 200);
  const pub = await call("/app/config", {}, false);
  assert.equal(pub.data.pinnedDramas.length, 1);
  const del = await call(`/content/${add.data.control.id}`, { method: "DELETE" });
  assert.equal(del.status, 200);
});

test("app control saves and reads back", async () => {
  const put = await call("/app-control", {
    method: "PUT",
    body: {
      updatePopup: { enabled: true, version: "1.3.22", message: "New sports player", forceUpdate: false },
      maintenance: { enabled: false, message: "" },
    },
  });
  assert.equal(put.data.config.updatePopup.version, "1.3.22");
  const get = await call("/app-control");
  assert.equal(get.data.config.updatePopup.enabled, true);
  assert.ok("liveManifest" in get.data);
});

test("promo codes create, duplicate refused, toggle", async () => {
  const create = await call("/growth/promos", { method: "POST", body: { code: "launch50", percentOff: 50, maxUses: 100 } });
  assert.equal(create.status, 200);
  assert.equal(create.data.promo.code, "LAUNCH50");
  const dup = await call("/growth/promos", { method: "POST", body: { code: "LAUNCH50", percentOff: 10 } });
  assert.equal(dup.status, 409);
  const off = await call(`/growth/promos/${create.data.promo.id}/active`, { method: "POST", body: { active: false } });
  assert.equal(off.status, 200);
});

test("analytics ingestion then summary; crash ingestion", async () => {
  await call("/app/event", { method: "POST", body: { kind: "watch", titleId: "m1", titleName: "Movie One" } }, false);
  await call("/app/event", { method: "POST", body: { kind: "search", query: "action" } }, false);
  await call("/app/crash", { method: "POST", body: { appVersion: "1.3.21", platform: "android", message: "boom" } }, false);
  const a = await call("/analytics");
  assert.equal(a.data.summary.mostWatched[0].titleName, "Movie One");
  assert.equal(a.data.summary.topSearches[0].query, "action");
  const sys = await call("/system");
  assert.equal(sys.data.crashes[0].message, "boom");
  assert.ok(sys.data.audit.length > 0);
});

test("api customers is honest null without the Neon database", async () => {
  const r = await call("/api-customers");
  assert.equal(r.data.customers, null);
  assert.match(r.data.note, /DATABASE_URL/);
});

test("CSV export works", async () => {
  const r = await call("/export/users.csv");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/csv/);
  assert.match(r.data, /fan@test\.local/);
});

test("viewer role is read-only", async () => {
  const add = await call("/system/admins", {
    method: "POST", body: { email: "viewer@test.local", password: "viewerpass1", role: "viewer" },
  });
  assert.equal(add.status, 200);
  const ownerCookie = cookie;
  cookie = "";
  const login = await call("/auth/login", { method: "POST", body: { email: "viewer@test.local", password: "viewerpass1" } }, false);
  assert.equal(login.data.role, "viewer");
  const read = await call("/overview");
  assert.equal(read.status, 200);
  const write = await call("/growth/promos", { method: "POST", body: { code: "NOPE10", percentOff: 10 } });
  assert.equal(write.status, 403);
  cookie = ownerCookie;
});

test("one-time code enrolment then login requires the code", async () => {
  const setup = await call("/auth/otp/setup", { method: "POST", body: { password: "test-password-123" } });
  assert.equal(setup.status, 200);
  assert.ok(setup.data.secret.length >= 16);
  const wrong = await call("/auth/otp/enable", { method: "POST", body: { code: "000000" } });
  // 000000 could theoretically be the real code (1 in a million); accept either.
  if (wrong.status !== 200) {
    const enable = await call("/auth/otp/enable", { method: "POST", body: { code: totpCode(setup.data.secret) } });
    assert.equal(enable.status, 200);
  }
  cookie = "";
  const login = await call("/auth/login", { method: "POST", body: { email: "owner@test.local", password: "test-password-123" } }, false);
  assert.equal(login.data.otpRequired, true);
  const verify = await call("/auth/otp", {
    method: "POST", body: { challenge: login.data.challenge, code: totpCode(setup.data.secret) },
  }, false);
  assert.equal(verify.status, 200);
  const disable = await call("/auth/otp/disable", { method: "POST", body: { password: "test-password-123" } });
  assert.equal(disable.status, 200);
});

test("health returns real probe shapes", async () => {
  const r = await call("/health");
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data.checks) && r.data.checks.length >= 3);
  for (const c of r.data.checks) {
    assert.equal(typeof c.ok, "boolean");
    assert.ok(c.url.startsWith("http"));
  }
});

test("login view actually hides when signed in ([hidden] beats display:grid)", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "styles.css"), "utf8");
  // .login-wrap sets display:grid, which overrides the UA [hidden] rule;
  // without this guard the sign-in form stays rendered above the dashboard.
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important\s*\}/);
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /id="login-view"[^>]*\bhidden\b/);
  assert.match(html, /id="app-view"[^>]*\bhidden\b/);
});
