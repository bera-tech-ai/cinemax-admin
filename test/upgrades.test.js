"use strict";
// Settings-in-dashboard, devices mapping, and the added sections.
// Memory mode; a fake OneSignal key is saved via Settings but no real
// OneSignal call is asserted beyond honest configured/error handling.
process.env.ADMIN_EMAIL = "owner@test.local";
process.env.ADMIN_PASSWORD = "test-password-123";
process.env.SESSION_SECRET = "test-session-secret-for-settings";
delete process.env.DATABASE_URL;
delete process.env.ONESIGNAL_REST_API_KEY;

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { app, ensureReady } = require("../dist/server");
const { encryptSetting, decryptSetting } = require("../dist/settings");
const { mapPlayer } = require("../dist/onesignal");

let server, base, cookie = "";
async function call(path, options = {}, useCookie = true) {
  const res = await fetch(base + "/api" + path, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json",
      ...(useCookie && cookie ? { Cookie: cookie } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  const sc = res.headers.get("set-cookie");
  if (sc && sc.includes("cinemax_admin_session=")) cookie = sc.split(";")[0];
  return { status: res.status, data };
}

before(async () => {
  await ensureReady();
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  await call("/auth/login", { method: "POST",
    body: { email: "owner@test.local", password: "test-password-123" } }, false);
});
after(() => server.close());

test("setting encryption round-trips and ciphertext hides the value", () => {
  const cipher = encryptSetting("super-secret-key-1234");
  assert.ok(!cipher.includes("super-secret"));
  assert.equal(decryptSetting(cipher), "super-secret-key-1234");
  assert.equal(decryptSetting("garbage"), null);
});

test("settings list is masked; saving OneSignal key flips configured state", async () => {
  const before_ = await call("/settings");
  const os = before_.data.settings.find((s) => s.key === "ONESIGNAL_REST_API_KEY");
  assert.equal(os.set, false);
  assert.equal(os.value, null);

  const save = await call("/settings/ONESIGNAL_REST_API_KEY", {
    method: "PUT", body: { value: "fake-rest-key-abcd" } });
  assert.equal(save.status, 200);
  assert.equal(save.data.setting.set, true);
  assert.equal(save.data.setting.source, "dashboard");
  assert.equal(save.data.setting.masked, "••••abcd");
  assert.equal(save.data.setting.value, null); // never returned in full

  const status = await call("/auth/status", {}, false);
  assert.equal(status.data.onesignalConfigured, true);

  const list = await call("/settings");
  assert.ok(!JSON.stringify(list.data).includes("fake-rest-key"));

  const unknown = await call("/settings/NOPE", { method: "PUT", body: { value: "x" } });
  assert.equal(unknown.status, 400);

  // Clear reverts to env fallback (unset here).
  await call("/settings/ONESIGNAL_REST_API_KEY", { method: "PUT", body: { value: "" } });
  const after_ = await call("/settings");
  assert.equal(after_.data.settings.find((s) => s.key === "ONESIGNAL_REST_API_KEY").set, false);
});

test("devices endpoint is honest before a key exists", async () => {
  const r = await call("/devices");
  assert.equal(r.status, 200);
  assert.equal(r.data.configured, false);
  assert.match(r.data.error, /Settings/);
  assert.deepEqual(r.data.devices, []);
});

test("mapPlayer maps a subscribed Galaxy A06 and a never-subscribed device", () => {
  const sub = mapPlayer({ id: "1", device_model: "SM-A065F", device_type: 1,
    device_os: "16", game_version: "1.3.21", country: "KE",
    notification_types: 1, session_count: 9, last_active: 1765530000, created_at: 1765270000 });
  assert.equal(sub.platform, "Android");
  assert.equal(sub.subscribed, true);
  assert.equal(sub.country, "KE");
  assert.equal(sub.appVersion, "1.3.21");
  const never = mapPlayer({ id: "2", device_model: "SM-A065F", device_type: 1,
    country: "TZ", notification_types: -2 });
  assert.equal(never.subscribed, false);
});

test("mapPlayer handles the real GET /players list payload (no notification_types)", () => {
  // Regression: the players LIST response omits notification_types, so
  // Devices showed 0 subscribed while Overview showed 5/6. Subscription
  // state in the list payload is invalid_identifier (false = subscribed).
  const base = { device_type: 1, device_os: "14", game_version: "1.3.21",
    language: "en", session_count: 3, last_active: 1765530000,
    created_at: 1765270000, tags: {}, external_user_id: null };
  const players = [
    { ...base, id: "p1", device_model: "SM-A065F", country: "KE", identifier: "fcm-token-1", invalid_identifier: false },
    { ...base, id: "p2", device_model: "SM-A065F", country: "KE", identifier: "fcm-token-2", invalid_identifier: false },
    { ...base, id: "p3", device_model: "SM-A325F", country: "KE", identifier: "fcm-token-3", invalid_identifier: false },
    { ...base, id: "p4", device_model: "SM-A055F", country: "TZ", identifier: "fcm-token-4", invalid_identifier: false },
    { ...base, id: "p5", device_model: "SM-G973F", country: "TZ", identifier: "fcm-token-5", invalid_identifier: false },
    { ...base, id: "p6", device_model: "SM-A065F", country: "TZ", identifier: null, invalid_identifier: true },
  ];
  const devices = players.map(mapPlayer);
  assert.equal(devices.filter((d) => d.subscribed).length, 5);
  assert.equal(devices.filter((d) => !d.subscribed).length, 1);
  assert.equal(devices[5].invalid, true);
  // CSV-style "t"/"f" flags and a tokenless record are never subscribed.
  assert.equal(mapPlayer({ ...base, id: "p7", identifier: "tok", invalid_identifier: "f" }).subscribed, true);
  assert.equal(mapPlayer({ ...base, id: "p8", identifier: "tok", invalid_identifier: "t" }).subscribed, false);
  assert.equal(mapPlayer({ ...base, id: "p9", identifier: null, invalid_identifier: false }).subscribed, false);
});

test("collections, flags, automation, support, moderation, changelog, faq", async () => {
  const col = await call("/collections", { method: "POST",
    body: { name: "Weekend picks", titleIds: "a1, b2" } });
  assert.equal(col.status, 200);
  assert.deepEqual(col.data.collection.titleIds, ["a1", "b2"]);

  const flag = await call("/experiments", { method: "POST",
    body: { key: "new_home", enabled: true, rolloutPercent: 10 } });
  assert.equal(flag.data.flags[0].rolloutPercent, 10);

  const pub = await call("/app/config", {}, false);
  assert.equal(pub.data.collections.length, 1);
  assert.equal(pub.data.featureFlags.new_home.rolloutPercent, 10);

  const rule = await call("/automation", { method: "POST", body: { kind: "winback" } });
  const run = await call(`/automation/${rule.data.rule.id}/run`, { method: "POST" });
  assert.equal(run.data.ok, true);
  const notifs = await call("/notifications");
  assert.ok(notifs.data.history.some((n) => n.id === run.data.draftId && n.status === "draft"));

  const ticket = await call("/app/support", { method: "POST",
    body: { email: "fan@test.local", message: "Sports not playing" } }, false);
  assert.equal(ticket.status, 201);
  const inbox = await call("/support");
  assert.equal(inbox.data.tickets.length, 1);
  const reply = await call(`/support/${ticket.data.ticketId}/reply`, {
    method: "POST", body: { reply: "Fixed in 1.3.21, please update" } });
  assert.equal(reply.data.ticket.status, "answered");

  await call("/support/faq", { method: "POST",
    body: { question: "How to download?", answer: "Tap Download on the movie page." } });
  const pub2 = await call("/app/config", {}, false);
  assert.equal(pub2.data.faq.length, 1);

  const report = await call("/app/report", { method: "POST",
    body: { kind: "comment", reason: "spam" } }, false);
  assert.equal(report.status, 201);
  await call("/moderation/blocked-words", { method: "POST", body: { words: "spam, scam" } });
  const mod = await call("/moderation");
  assert.deepEqual(mod.data.blockedWords, ["spam", "scam"]);
  assert.equal(mod.data.reports.length, 1);

  await call("/developer/changelog", { method: "POST",
    body: { version: "1.3.21", notes: "Genre grid + offline subtitles" } });
  const dev = await call("/developer");
  assert.equal(dev.data.changelog[0].version, "1.3.21");

  const ref = await call("/app/referral", { method: "POST", body: { code: "LAUNCH50" } }, false);
  assert.equal(ref.status, 201);
  const growth = await call("/growth");
  assert.equal(growth.data.referrals.length, 1);
});

test("live and fraud sections respond with real empty states", async () => {
  const live = await call("/live");
  assert.equal(live.status, 200);
  assert.equal(live.data.windowMinutes, 15);
  const fraud = await call("/fraud");
  assert.equal(fraud.status, 200);
  assert.ok(Array.isArray(fraud.data.bannedUsers));
});

const { dedupeDevices, friendlyModelName } = require("../dist/onesignal");

test("friendlyModelName turns model codes into phone names", () => {
  assert.equal(friendlyModelName("SM-A065F"), "Samsung Galaxy A06");
  assert.equal(friendlyModelName("SM-A055F"), "Samsung Galaxy A05");
  assert.equal(friendlyModelName("SM-G973U"), "Samsung Galaxy S10");
  assert.equal(friendlyModelName("SM-A325N"), "Samsung Galaxy A32");
  assert.equal(friendlyModelName("SM-A155F"), "Samsung Galaxy A15");
  assert.equal(friendlyModelName("SM-S918B"), "Samsung Galaxy S23 Ultra");
  assert.equal(friendlyModelName("TECNO Spark 20"), "TECNO Spark 20");
  assert.equal(friendlyModelName("XX-UNKNOWN1"), "XX-UNKNOWN1");
});

test("dedupeDevices merges one phone's records, keeps different people apart", () => {
  const base = { device_type: 1, device_os: "14", game_version: "1.3.21",
    language: "en", country: "KE", tags: {}, external_user_id: null };
  const t = (iso) => Math.floor(new Date(iso).getTime() / 1000);
  const players = [
    // Bera's phone, old install then reinstall (same ad_id, sequential).
    { ...base, id: "old", device_model: "SM-A065F", identifier: "tok-old",
      invalid_identifier: true, ad_id: "ad-bera", session_count: 4,
      created_at: t("2026-12-08T10:00:00Z"), last_active: t("2026-12-09T10:00:00Z") },
    { ...base, id: "new", device_model: "SM-A065F", identifier: "tok-new",
      invalid_identifier: false, ad_id: "ad-bera", session_count: 6,
      created_at: t("2026-12-10T10:00:00Z"), last_active: t("2026-12-12T10:00:00Z") },
    // A different person with the same model, active at the same time.
    { ...base, id: "other", device_model: "SM-A065F", identifier: "tok-other",
      invalid_identifier: false, ad_id: "ad-other", session_count: 2,
      created_at: t("2026-12-09T12:00:00Z"), last_active: t("2026-12-12T09:00:00Z") },
    // Reinstall with no ad_id: same fingerprint, old record quiet before
    // the new one was created -> probable same phone.
    { ...base, id: "r-old", device_model: "SM-A325N", identifier: null,
      invalid_identifier: true, session_count: 1,
      created_at: t("2026-12-08T08:00:00Z"), last_active: t("2026-12-08T09:00:00Z") },
    { ...base, id: "r-new", device_model: "SM-A325N", identifier: "tok-r",
      invalid_identifier: false, session_count: 3,
      created_at: t("2026-12-11T08:00:00Z"), last_active: t("2026-12-12T08:00:00Z") },
  ];
  const phones = dedupeDevices(players.map(mapPlayer));
  assert.equal(phones.length, 3);
  const bera = phones.find((d) => d.id === "new");
  assert.equal(bera.recordCount, 2);
  assert.equal(bera.sessionCount, 10);
  assert.equal(bera.subscribed, true);
  assert.equal(bera.modelName, "Samsung Galaxy A06");
  assert.equal(phones.find((d) => d.id === "other").recordCount, 1);
  assert.equal(phones.find((d) => d.id === "r-new").recordCount, 2);
  assert.equal(phones.filter((d) => d.subscribed).length, 3);
});

test("send path uses the dashboard-saved OneSignal key (not just env)", async () => {
  // Regression: a failed history entry claimed the key was not set even
  // though Settings had it. The send route must resolve credentials the
  // same way Overview/Devices do — dashboard-saved value included.
  await call("/settings/ONESIGNAL_REST_API_KEY", {
    method: "PUT", body: { value: "dashboard-saved-key-7777" } });
  const draft = await call("/notifications", {
    method: "POST",
    body: { title: "Cinemax v1.3.21 is out", body: "Update now", audience: "all" },
  });
  assert.equal(draft.status, 200);

  const realFetch = global.fetch;
  let seenAuth = null;
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith("https://onesignal.com/api/v1/notifications")) {
      seenAuth = options.headers.Authorization;
      return new Response(JSON.stringify({ id: "os-test-id" }),
        { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return realFetch(url, options);
  };
  try {
    const send = await call(`/notifications/${draft.data.notification.id}/send`,
      { method: "POST" });
    assert.equal(send.status, 200);
    assert.equal(send.data.onesignalId, "os-test-id");
    assert.equal(seenAuth, "Basic dashboard-saved-key-7777");
  } finally {
    global.fetch = realFetch;
    await call("/settings/ONESIGNAL_REST_API_KEY", { method: "PUT", body: { value: "" } });
  }
  const history = await call("/notifications");
  assert.equal(history.data.history[0].status, "sent");
});

test("SPA uses in-page two-tap confirm, never the native dialog", () => {
  // Native confirm dialogs are auto-dismissed by automated browsers and
  // suppressed in in-app browsers (WhatsApp) — "Send now" looked dead.
  const fs = require("node:fs");
  const path = require("node:path");
  const js = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.ok(!js.includes("confirm("), "app.js must not call the native confirm dialog");
  assert.match(js, /armConfirm\(b, "Tap again to send/);
});

test("push payload targets explicit subscription IDs, segments only as fallback", () => {
  // Regression: segment names resolved to zero players on this app
  // ("All included players are not subscribed") despite 5 subscribed
  // phones — first "Subscribed Users", then "Total Subscriptions"
  // could not be trusted either (app segments are Total/Active/
  // Engaged/Inactive Users). Exact subscription IDs are the route.
  const { buildPushPayload } = require("../dist/onesignal");
  const base = { title: "T", body: "B", targetUserId: null, deepLink: null };

  const all = buildPushPayload("app-1", { ...base, audience: "all" }, ["p1", "p2", "p3"]);
  assert.deepEqual(all.include_subscription_ids, ["p1", "p2", "p3"]);
  assert.equal(all.app_id, "app-1");
  assert.deepEqual(all.headings, { en: "T" });
  assert.deepEqual(all.contents, { en: "B" });
  assert.ok(!("included_segments" in all) && !("filters" in all) &&
            !("include_aliases" in all) && !("target_channel" in all));

  const premium = buildPushPayload("app-1", { ...base, audience: "premium" }, ["p9"]);
  assert.deepEqual(premium.include_subscription_ids, ["p9"]);
  assert.ok(!("included_segments" in premium) && !("filters" in premium));

  // Fallback when the players list can't be fetched.
  const fallback = buildPushPayload("app-1", { ...base, audience: "all" });
  assert.deepEqual(fallback.included_segments, ["Total Subscriptions"]);
  assert.equal(fallback.target_channel, "push");

  const one = buildPushPayload("app-1",
    { ...base, audience: "user", targetUserId: "u-9", deepLink: "cinemax://x" });
  assert.deepEqual(one.include_aliases, { external_id: ["u-9"] });
  assert.equal(one.target_channel, "push");
  assert.equal(one.url, "cinemax://x");
  assert.ok(!("included_segments" in one) && !("include_subscription_ids" in one));
});

test("phone nav is a bottom tab bar + More sheet, never sideways scroll", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const pub = (f) => fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8");
  const css = pub("styles.css");
  const js = pub("app.js");
  const html = pub("index.html");
  // The old horizontally scrolling pill row is gone.
  assert.ok(!/\.nav\{[^}]*overflow-x/.test(css), "nav must not scroll sideways");
  assert.ok(!/\.nav\{[^}]*flex-direction:row/.test(css), "nav must not be a pill row");
  // Bottom tab bar + More sheet exist and are wired.
  assert.match(html, /id="tabbar"/);
  assert.match(html, /id="more-sheet"[^>]*\bhidden\b/);
  assert.match(css, /\.tabbar\{[^}]*position:fixed[^}]*bottom:0/);
  assert.match(js, /TAB_SECTIONS = \["overview", "devices", "notifications", "users"\]/);
  assert.match(js, /data-more/);
  // Every section stays reachable from the sheet (grouped list built from
  // the same SECTION_GROUPS as the desktop sidebar).
  assert.match(js, /moreNav\.innerHTML = SECTION_GROUPS\.map/);
  // Sign-out reachable on phone too.
  assert.match(html, /id="more-logout-btn"/);
});

test("festive theme: default on/medium in public config, toggle persists + audit-logged", async () => {
  // Default seed: nothing saved yet in this process, so the public config
  // must already carry the contract shape with enabled=true, medium.
  const pub = await call("/app/config", {}, false);
  assert.deepEqual(pub.data.festiveTheme, { enabled: true, intensity: "medium" });
  const admin = await call("/app-control");
  assert.deepEqual(admin.data.config.festiveTheme, { enabled: true, intensity: "medium" });

  // Toggle off + full intensity via the same save as the other controls.
  const put = await call("/app-control", { method: "PUT", body: {
    updatePopup: { enabled: false, version: "", message: "", forceUpdate: false },
    maintenance: { enabled: false, message: "" },
    festiveTheme: { enabled: false, intensity: "full" },
  } });
  assert.equal(put.status, 200);
  assert.deepEqual(put.data.config.festiveTheme, { enabled: false, intensity: "full" });
  const pub2 = await call("/app/config", {}, false);
  assert.deepEqual(pub2.data.festiveTheme, { enabled: false, intensity: "full" });

  // Invalid intensity is normalised, never published as-is.
  const bad = await call("/app-control", { method: "PUT", body: {
    updatePopup: { enabled: false, version: "", message: "", forceUpdate: false },
    maintenance: { enabled: false, message: "" },
    festiveTheme: { enabled: true, intensity: "extreme" },
  } });
  assert.deepEqual(bad.data.config.festiveTheme, { enabled: true, intensity: "medium" });

  // A save omitting festiveTheme (older client) keeps the saved value.
  await call("/app-control", { method: "PUT", body: {
    updatePopup: { enabled: false, version: "", message: "", forceUpdate: false },
    maintenance: { enabled: false, message: "" },
    festiveTheme: { enabled: true, intensity: "light" },
  } });
  const omit = await call("/app-control", { method: "PUT", body: {
    updatePopup: { enabled: true, version: "1.3.22", message: "hi", forceUpdate: false },
    maintenance: { enabled: false, message: "" },
  } });
  assert.deepEqual(omit.data.config.festiveTheme, { enabled: true, intensity: "light" });

  // Restore the shipped default and prove the audit log recorded changes.
  await call("/app-control", { method: "PUT", body: {
    updatePopup: { enabled: false, version: "", message: "", forceUpdate: false },
    maintenance: { enabled: false, message: "" },
    festiveTheme: { enabled: true, intensity: "medium" },
  } });
  const sys = await call("/system");
  assert.ok(sys.data.audit.some((a) => a.action === "festive_theme" &&
    /enabled=false intensity=full/.test(a.detail)), "festive_theme audit entry");
});
