"use strict";
// Cinemax Admin SPA. Every number comes from the API; sections with no data
// yet show honest empty states instead of invented stats.

const SECTIONS = [
  ["overview", "Overview"],
  ["users", "Users"],
  ["money", "Money"],
  ["notifications", "Notifications"],
  ["content", "Content"],
  ["app-control", "App control"],
  ["health", "Health"],
  ["analytics", "Analytics"],
  ["growth", "Growth"],
  ["api-customers", "API customers"],
  ["system", "System"],
];

let me = null;
let otpChallenge = null;

const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString() : "—");
const kes = (n) => "KES " + Number(n || 0).toLocaleString();

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.hidden = true), 4200);
}

async function api(path, options = {}) {
  const res = await fetch("/api" + path, {
    headers: { "Content-Type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/auth/login" && path !== "/auth/otp") {
    showLogin();
    throw new Error("Session expired — sign in again");
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function emptyState(title, body) {
  return `<div class="empty"><strong>${esc(title)}</strong>${esc(body)}</div>`;
}

function statCard(label, value, hint) {
  return `<div class="card"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>${hint ? `<div class="hint">${esc(hint)}</div>` : ""}</div>`;
}

// ---------------- Login ----------------
function showLogin() {
  $("#app-view").hidden = true;
  $("#login-view").hidden = false;
  api("/auth/status")
    .then((s) => {
      if (!s.loginConfigured) {
        const box = $("#login-setup");
        box.hidden = false;
        box.textContent =
          "Admin login is not configured yet. Set ADMIN_EMAIL and ADMIN_PASSWORD in the environment (Vercel → Settings → Environment Variables, or a local .env), then redeploy. See the README.";
      }
    })
    .catch(() => {});
}

async function showApp() {
  me = await api("/auth/me");
  $("#login-view").hidden = true;
  $("#app-view").hidden = false;
  $("#whoami").textContent = `${me.email} · ${me.role}`;
  const nav = $("#nav");
  nav.innerHTML = SECTIONS.map(
    ([id, label]) => `<button data-section="${id}">${label}</button>`
  ).join("");
  nav.querySelectorAll("button").forEach((btn) =>
    btn.addEventListener("click", () => go(btn.dataset.section))
  );
  go(location.hash.replace("#", "") || "overview");
}

function go(section) {
  if (!SECTIONS.some(([id]) => id === section)) section = "overview";
  location.hash = section;
  document.querySelectorAll("#nav button").forEach((b) =>
    b.classList.toggle("active", b.dataset.section === section)
  );
  const main = $("#main");
  main.innerHTML = `<p class="sub">Loading…</p>`;
  RENDER[section](main).catch((err) => {
    main.innerHTML = `<div class="empty"><strong>Could not load</strong>${esc(err.message)}</div>`;
  });
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#login-btn");
  const errBox = $("#login-error");
  errBox.hidden = true;
  btn.disabled = true;
  try {
    if (otpChallenge) {
      await api("/auth/otp", { method: "POST", body: { challenge: otpChallenge, code: $("#login-otp").value } });
      otpChallenge = null;
      await showApp();
      return;
    }
    const result = await api("/auth/login", {
      method: "POST",
      body: { email: $("#login-email").value, password: $("#login-password").value },
    });
    if (result.otpRequired) {
      otpChallenge = result.challenge;
      $("#otp-row").hidden = false;
      btn.textContent = "Verify code";
      $("#login-otp").focus();
      return;
    }
    await showApp();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

$("#logout-btn").addEventListener("click", async () => {
  await api("/auth/logout", { method: "POST" }).catch(() => {});
  location.hash = "";
  showLogin();
});

// ---------------- Sections ----------------
const RENDER = {
  async overview(main) {
    const d = await api("/overview");
    const s = d.stats;
    const subs = d.subscribers.configured
      ? statCard("Push subscribers", d.subscribers.messageablePlayers, `${d.subscribers.players} devices registered in OneSignal`)
      : statCard("Push subscribers", "—", "Add ONESIGNAL_REST_API_KEY to see the real OneSignal count here");
    main.innerHTML = `
      <h1>Overview</h1>
      <p class="sub">Live app version: <strong>${esc(d.liveAppVersion || "unknown")}</strong> (from the update manifest).
      Database: ${d.databaseConnected ? "connected (Neon)" : "not connected yet — set DATABASE_URL"}.</p>
      <div class="cards">
        ${statCard("App users", s.totalUsers, d.accountsLaunched ? "" : "Accounts launch with the next app update")}
        ${statCard("Active (7 days)", s.activeUsers7d)}
        ${statCard("Premium users", s.premiumUsers)}
        ${statCard("Revenue (all time)", kes(s.revenueKes), `${kes(s.revenue30dKes)} in the last 30 days`)}
        ${subs}
        ${statCard("Payments", `${s.paymentsSuccess} ok · ${s.paymentsFailed} failed`)}
      </div>
      ${d.accountsLaunched ? "" : emptyState("No users yet", "Cinemax accounts launch with the next app update. The accounts, premium and payments tables already exist — real numbers will appear here from the first signup. Nothing on this page is estimated.")}
      <h2>App versions in use</h2>
      ${s.appVersions.length
        ? `<div class="panel table-wrap"><table><tr><th>Version</th><th>Users</th></tr>${s.appVersions.map((v) => `<tr><td>${esc(v.version)}</td><td>${v.users}</td></tr>`).join("")}</table></div>`
        : emptyState("No version data yet", "Versions appear once signed-in users open the app.")}
    `;
  },

  async users(main) {
    main.innerHTML = `
      <h1>Users</h1>
      <p class="sub">App accounts. Search, grant or revoke premium, ban.</p>
      <div class="row">
        <input class="grow" id="user-q" placeholder="Search email or name">
        <select id="user-plan" style="width:auto">
          <option value="">All plans</option><option value="premium">Premium</option>
          <option value="free">Free</option><option value="banned">Banned</option>
        </select>
        <button class="btn" id="user-search">Search</button>
      </div>
      <div id="user-results"></div>`;
    const load = async () => {
      const q = encodeURIComponent($("#user-q").value);
      const plan = encodeURIComponent($("#user-plan").value);
      const d = await api(`/users?q=${q}&plan=${plan}`);
      const box = $("#user-results");
      if (!d.users.length) {
        box.innerHTML = emptyState("No users yet", "Accounts launch with the next app update. When people sign up in the app they will show here, ready to grant premium or ban.");
        return;
      }
      box.innerHTML = `<div class="panel table-wrap"><table>
        <tr><th>User</th><th>Plan</th><th>App</th><th>Joined</th><th>Actions</th></tr>
        ${d.users.map((u) => `<tr>
          <td><strong>${esc(u.name || "—")}</strong><br><span class="muted">${esc(u.email)}</span>
            ${u.banned ? ' <span class="badge banned">banned</span>' : ""}</td>
          <td><span class="badge ${u.plan}">${esc(u.plan)}</span>
            ${u.premiumUntil ? `<br><span class="muted">until ${esc(fmtDate(u.premiumUntil))}</span>` : ""}</td>
          <td>${esc(u.appVersion || "—")}<br><span class="muted">${esc(u.platform || "")}</span></td>
          <td>${esc(fmtDate(u.createdAt))}</td>
          <td><div class="actions">
            <button class="btn btn-small" data-grant="${u.id}">+30d premium</button>
            ${u.plan === "premium" ? `<button class="btn-ghost btn-small" data-revoke="${u.id}">Revoke</button>` : ""}
            <button class="${u.banned ? "btn-ghost" : "btn-danger"} btn-small" data-ban="${u.id}" data-banned="${u.banned}">${u.banned ? "Unban" : "Ban"}</button>
          </div></td></tr>`).join("")}
      </table></div>`;
      box.querySelectorAll("[data-grant]").forEach((b) => b.addEventListener("click", async () => {
        await api(`/users/${b.dataset.grant}/premium`, { method: "POST", body: { days: 30 } });
        toast("Premium granted for 30 days"); load();
      }));
      box.querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", async () => {
        await api(`/users/${b.dataset.revoke}/revoke-premium`, { method: "POST" });
        toast("Premium revoked"); load();
      }));
      box.querySelectorAll("[data-ban]").forEach((b) => b.addEventListener("click", async () => {
        const banned = b.dataset.banned !== "true";
        await api(`/users/${b.dataset.ban}/ban`, { method: "POST", body: { banned } });
        toast(banned ? "User banned" : "User unbanned"); load();
      }));
    };
    $("#user-search").addEventListener("click", load);
    $("#user-q").addEventListener("keydown", (e) => { if (e.key === "Enter") load(); });
    await load();
  },

  async money(main) {
    const d = await api("/money");
    const t = d.totals;
    main.innerHTML = `
      <h1>Money</h1>
      <p class="sub">M-Pesa premium payments from the app.${d.payheroConfigured ? "" : " PayHero env vars are not set yet, so no M-Pesa prompt can be sent — records will still appear here once accounts launch."}</p>
      <div class="cards">
        ${statCard("Revenue", kes(t.revenueKes))}
        ${statCard("Successful", t.success)}
        ${statCard("Failed", t.failed)}
        ${statCard("Pending", t.pending)}
        ${statCard("Refunded", t.refunded)}
      </div>
      ${d.payments.length ? `<div class="panel table-wrap"><table>
        <tr><th>When</th><th>User</th><th>Amount</th><th>Phone</th><th>Status</th><th></th></tr>
        ${d.payments.map((p) => `<tr>
          <td>${esc(fmtDate(p.createdAt))}</td><td>${esc(p.userEmail)}</td>
          <td>${kes(p.amount)}</td><td>${esc(p.phone)}</td>
          <td><span class="badge ${esc(p.status)}">${esc(p.status)}</span>
            ${p.reference ? `<br><span class="muted mono">${esc(p.reference)}</span>` : ""}</td>
          <td>${p.status === "success" ? `<button class="btn-danger btn-small" data-refund="${p.id}">Refund</button>` : ""}</td>
        </tr>`).join("")}
      </table></div>`
      : emptyState("No payments yet", "Premium payments appear here once accounts and PayHero are live in the app. Failures and refunds will be listed with the same honesty — no totals are estimated.")}`;
    main.querySelectorAll("[data-refund]").forEach((b) => b.addEventListener("click", async () => {
      if (!confirm("Mark this payment refunded and revoke the user's premium? You still send the M-Pesa reversal manually.")) return;
      const r = await api(`/money/${b.dataset.refund}/refund`, { method: "POST" });
      toast(r.note); go("money");
    }));
  },

  async notifications(main) {
    const d = await api("/notifications");
    main.innerHTML = `
      <h1>Notifications</h1>
      <p class="sub">Push via OneSignal (app ${esc(d.onesignalAppId)}).
      ${d.onesignalConfigured
        ? `Subscribers: <strong>${d.subscribers.configured ? d.subscribers.messageablePlayers : "—"}</strong> messageable devices.`
        : `<strong>ONESIGNAL_REST_API_KEY is not set</strong> — you can compose and save drafts, but sending stays off until you add the key in Vercel env.`}</p>
      <div class="panel">
        <h2 style="margin-top:0">Compose</h2>
        <label>Title<input id="n-title" maxlength="80" placeholder="New drama just dropped"></label>
        <label>Message<textarea id="n-body" maxlength="240" placeholder="Watch episode 1 now…"></textarea></label>
        <label>Send to
          <select id="n-audience">
            <option value="all">All subscribers</option>
            <option value="premium">Premium users only</option>
            <option value="user">One user (by account ID)</option>
          </select></label>
        <label id="n-target-row" hidden>User account ID<input id="n-target" placeholder="From the Users page"></label>
        <label>Deep link (optional)<input id="n-link" placeholder="cinemax://drama/… or https://…"></label>
        <div class="row" style="margin-top:16px">
          <button class="btn" id="n-save">Save draft</button>
          <span class="muted">Sending is a separate, confirmed step from the history below.</span>
        </div>
      </div>
      <h2>History</h2>
      ${d.history.length ? `<div class="panel table-wrap"><table>
        <tr><th>When</th><th>Message</th><th>Audience</th><th>Status</th><th></th></tr>
        ${d.history.map((n) => `<tr>
          <td>${esc(fmtDate(n.createdAt))}<br><span class="muted">${esc(n.createdBy)}</span></td>
          <td><strong>${esc(n.title)}</strong><br>${esc(n.body)}
            ${n.deepLink ? `<br><span class="muted mono">${esc(n.deepLink)}</span>` : ""}
            ${n.error ? `<br><span class="error">${esc(n.error)}</span>` : ""}</td>
          <td>${esc(n.audience)}</td>
          <td><span class="badge ${esc(n.status)}">${esc(n.status)}</span></td>
          <td>${n.status !== "sent" ? `<button class="btn btn-small" data-send="${n.id}">Send now</button>` : ""}</td>
        </tr>`).join("")}
      </table></div>`
      : emptyState("No notifications yet", "Drafts you compose and every send (or failed send) will be recorded here.")}`;
    $("#n-audience").addEventListener("change", (e) => {
      $("#n-target-row").hidden = e.target.value !== "user";
    });
    $("#n-save").addEventListener("click", async () => {
      try {
        await api("/notifications", {
          method: "POST",
          body: {
            title: $("#n-title").value, body: $("#n-body").value,
            audience: $("#n-audience").value, targetUserId: $("#n-target").value,
            deepLink: $("#n-link").value,
          },
        });
        toast("Draft saved"); go("notifications");
      } catch (err) { toast(err.message); }
    });
    main.querySelectorAll("[data-send]").forEach((b) => b.addEventListener("click", async () => {
      if (!confirm("Send this push notification now? This goes to real phones.")) return;
      b.disabled = true;
      try {
        await api(`/notifications/${b.dataset.send}/send`, { method: "POST" });
        toast("Push sent");
      } catch (err) { toast(err.message); }
      go("notifications");
    }));
  },

  async content(main) {
    const d = await api("/content");
    const kindLabel = { feature: "Featured", pin_drama: "Pinned drama", hide: "Hidden" };
    main.innerHTML = `
      <h1>Content</h1>
      <p class="sub">${esc(d.dramaCatalogue.note)}</p>
      <div class="panel">
        <h2 style="margin-top:0">Add a control</h2>
        <div class="row">
          <select id="c-kind" style="width:auto">
            <option value="feature">Feature title</option>
            <option value="pin_drama">Pin drama</option>
            <option value="hide">Hide title</option>
          </select>
          <input class="grow" id="c-title-id" placeholder="Title ID (from the catalogue)">
          <input class="grow" id="c-title-name" placeholder="Title name (for your reference)">
          <button class="btn" id="c-add">Add</button>
        </div>
      </div>
      ${d.controls.length ? `<div class="panel table-wrap"><table>
        <tr><th>Control</th><th>Title</th><th>Added</th><th></th></tr>
        ${d.controls.map((c) => `<tr>
          <td><span class="badge">${esc(kindLabel[c.kind] || c.kind)}</span></td>
          <td><strong>${esc(c.titleName || "—")}</strong><br><span class="muted mono">${esc(c.titleId)}</span></td>
          <td>${esc(fmtDate(c.createdAt))}</td>
          <td><button class="btn-danger btn-small" data-remove="${c.id}">Remove</button></td>
        </tr>`).join("")}
      </table></div>`
      : emptyState("No content controls yet", "Feature a title, pin a drama, or hide a title. Controls are stored now and the app obeys them once the update that reads this config ships.")}`;
    $("#c-add").addEventListener("click", async () => {
      try {
        await api("/content", {
          method: "POST",
          body: { kind: $("#c-kind").value, titleId: $("#c-title-id").value, titleName: $("#c-title-name").value },
        });
        toast("Control saved"); go("content");
      } catch (err) { toast(err.message); }
    });
    main.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/content/${b.dataset.remove}`, { method: "DELETE" });
      toast("Removed"); go("content");
    }));
  },

  async "app-control"(main) {
    const d = await api("/app-control");
    const c = d.config;
    const m = d.liveManifest || {};
    main.innerHTML = `
      <h1>App control</h1>
      <p class="sub">${esc(d.note)}</p>
      <div class="cards">
        ${statCard("Live version (manifest)", m.version || "—", m.title || "")}
        ${statCard("Live APK", m.url ? "Set" : "—", m.url || "")}
      </div>
      <div class="panel">
        <h2 style="margin-top:0">Update popup</h2>
        <label class="switch"><input type="checkbox" id="ac-popup-enabled" ${c.updatePopup.enabled ? "checked" : ""}> Show update popup</label>
        <label>Version<input id="ac-version" value="${esc(c.updatePopup.version)}" placeholder="1.3.22"></label>
        <label>Message<textarea id="ac-message" placeholder="What's new…">${esc(c.updatePopup.message)}</textarea></label>
        <label class="switch"><input type="checkbox" id="ac-force" ${c.updatePopup.forceUpdate ? "checked" : ""}> Force update (block old versions)</label>
      </div>
      <div class="panel">
        <h2 style="margin-top:0">Maintenance banner</h2>
        <label class="switch"><input type="checkbox" id="ac-maint-enabled" ${c.maintenance.enabled ? "checked" : ""}> Show maintenance banner</label>
        <label>Message<textarea id="ac-maint-message" placeholder="We're fixing sports streams, back soon…">${esc(c.maintenance.message)}</textarea></label>
      </div>
      <div class="row" style="margin-top:16px"><button class="btn" id="ac-save">Save app control</button>
      <span class="muted">Manifest: <span class="mono">${esc(d.manifestUrl)}</span></span></div>`;
    $("#ac-save").addEventListener("click", async () => {
      await api("/app-control", {
        method: "PUT",
        body: {
          updatePopup: {
            enabled: $("#ac-popup-enabled").checked,
            version: $("#ac-version").value,
            message: $("#ac-message").value,
            forceUpdate: $("#ac-force").checked,
          },
          maintenance: {
            enabled: $("#ac-maint-enabled").checked,
            message: $("#ac-maint-message").value,
          },
        },
      });
      toast("App control saved");
    });
  },

  async health(main) {
    const d = await api("/health");
    main.innerHTML = `
      <h1>Health</h1>
      <p class="sub">Real probes, run just now. Database: ${d.database.connected ? "connected (Neon)" : "not connected — memory mode"}.
      Dashboard uptime: ${Math.floor(d.dashboardUptimeSeconds / 60)} min.
      OneSignal key: ${d.onesignalConfigured ? "set" : "not set"} · PayHero: ${d.payheroConfigured ? "set" : "not set"}.</p>
      <div class="panel table-wrap"><table>
        <tr><th>Check</th><th>Status</th><th>Response</th><th>Detail</th></tr>
        ${d.checks.map((c) => `<tr>
          <td><strong>${esc(c.name)}</strong><br><span class="muted mono">${esc(c.url)}</span></td>
          <td><span class="badge ${c.ok ? "ok" : "down"}">${c.ok ? "up" : "down"}</span></td>
          <td>${c.ms === null ? "—" : c.ms + " ms"}</td>
          <td>${esc(c.detail)}</td>
        </tr>`).join("")}
      </table></div>
      <div class="row" style="margin-top:16px"><button class="btn-ghost" id="h-again">Run checks again</button></div>`;
    $("#h-again").addEventListener("click", () => go("health"));
  },

  async analytics(main) {
    const d = await api("/analytics");
    const s = d.summary;
    main.innerHTML = `
      <h1>Analytics</h1>
      <p class="sub">From events the app reports (watch, search, download, share, open).</p>
      <div class="cards">
        ${statCard("App opens (7 days)", s.opens7d)}
        ${statCard("Downloads", s.downloads)}
        ${statCard("Shares", s.shares)}
        ${statCard("Active users (7 days)", d.activeUsers7d, d.totalUsers ? `of ${d.totalUsers} accounts` : "Accounts not launched yet")}
      </div>
      ${d.retentionNote ? emptyState("No analytics yet", d.retentionNote) : `
      <h2>Most watched</h2>
      <div class="panel table-wrap"><table><tr><th>Title</th><th>Views</th></tr>
        ${s.mostWatched.map((w) => `<tr><td>${esc(w.titleName)}</td><td>${w.views}</td></tr>`).join("") || '<tr><td colspan="2" class="muted">No watches recorded yet</td></tr>'}
      </table></div>
      <h2>Top searches</h2>
      <div class="panel table-wrap"><table><tr><th>Search</th><th>Count</th></tr>
        ${s.topSearches.map((w) => `<tr><td>${esc(w.query)}</td><td>${w.searches}</td></tr>`).join("") || '<tr><td colspan="2" class="muted">No searches recorded yet</td></tr>'}
      </table></div>`}`;
  },

  async growth(main) {
    const d = await api("/growth");
    main.innerHTML = `
      <h1>Growth</h1>
      <p class="sub">Promo codes work now; referrals and share stats fill in once accounts and app event reporting launch.</p>
      <div class="cards">
        ${statCard("Referrals", d.counts.referrals)}
        ${statCard("Shares", d.counts.shares)}
        ${statCard("Promo redemptions", d.counts.promoRedemptions)}
      </div>
      <div class="panel">
        <h2 style="margin-top:0">New promo code</h2>
        <div class="row">
          <input class="grow" id="g-code" placeholder="Code e.g. LAUNCH50" style="text-transform:uppercase">
          <input id="g-percent" type="number" min="1" max="100" placeholder="% off" style="width:110px">
          <input id="g-max" type="number" min="1" placeholder="Max uses (optional)" style="width:170px">
          <button class="btn" id="g-add">Create</button>
        </div>
      </div>
      ${d.promos.length ? `<div class="panel table-wrap"><table>
        <tr><th>Code</th><th>Discount</th><th>Uses</th><th>Status</th><th></th></tr>
        ${d.promos.map((p) => `<tr>
          <td class="mono"><strong>${esc(p.code)}</strong></td>
          <td>${p.percentOff}% off</td>
          <td>${p.uses}${p.maxUses ? " / " + p.maxUses : ""}</td>
          <td><span class="badge ${p.active ? "ok" : "draft"}">${p.active ? "active" : "off"}</span></td>
          <td><button class="btn-ghost btn-small" data-toggle="${p.id}" data-active="${p.active}">${p.active ? "Turn off" : "Turn on"}</button></td>
        </tr>`).join("")}
      </table></div>`
      : emptyState("No promo codes yet", "Create one above — for example LAUNCH50 for 50% off the first premium month.")}`;
    $("#g-add").addEventListener("click", async () => {
      try {
        await api("/growth/promos", {
          method: "POST",
          body: { code: $("#g-code").value, percentOff: Number($("#g-percent").value), maxUses: $("#g-max").value ? Number($("#g-max").value) : null },
        });
        toast("Promo code created"); go("growth");
      } catch (err) { toast(err.message); }
    });
    main.querySelectorAll("[data-toggle]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/growth/promos/${b.dataset.toggle}/active`, { method: "POST", body: { active: b.dataset.active !== "true" } });
      go("growth");
    }));
  },

  async "api-customers"(main) {
    const d = await api("/api-customers");
    main.innerHTML = `
      <h1>Cinemax API customers</h1>
      <p class="sub">Real customers of <span class="mono">${esc(d.apiUrl)}</span>, read from the live cinemax_api database. Keys are masked.</p>
      ${d.customers === null
        ? emptyState("Database not connected", d.note)
        : d.customers.length
          ? `<div class="panel table-wrap"><table>
              <tr><th>Customer</th><th>Plan / key</th><th>Usage today</th><th>Usage total</th><th>Joined</th></tr>
              ${d.customers.map((c) => `<tr>
                <td><strong>${esc(c.name)}</strong>${c.isAdmin ? ' <span class="badge premium">admin</span>' : ""}<br><span class="muted">${esc(c.email)}</span></td>
                <td>${c.keys.map((k) => `<span class="badge">${esc(k.plan)}</span> <span class="mono muted">${esc(k.maskedKey)}</span> <span class="muted">${esc(k.status)}</span>`).join("<br>") || '<span class="muted">no key</span>'}</td>
                <td>${c.usageToday.toLocaleString()}</td>
                <td>${c.usageTotal.toLocaleString()}</td>
                <td>${esc(fmtDate(c.createdAt))}</td>
              </tr>`).join("")}
            </table></div>`
          : emptyState("No API customers yet", "Customers appear here as they register on the Cinemax API site.")}`;
  },

  async system(main) {
    const d = await api("/system");
    main.innerHTML = `
      <h1>System</h1>
      <p class="sub">Crash reports, audit log, admin roles, exports, and your one-time-code setting.</p>

      <h2>Your one-time code (optional)</h2>
      <div class="panel">
        <p class="sub" style="margin-bottom:10px">Built ready, not forced. Turn it on when you want a 6-digit authenticator code at sign-in. Enabling needs your password plus a valid code, so you can't lock yourself out halfway.</p>
        <div class="row">
          <input class="grow" type="password" id="otp-password" placeholder="Your current password">
          <button class="btn-ghost" id="otp-setup">Set up</button>
          <button class="btn-ghost" id="otp-disable">Turn off</button>
        </div>
        <div id="otp-enrol" hidden>
          <p class="sub" style="margin-top:14px">Add this secret to your authenticator app (Google Authenticator, Authy…), then enter the 6-digit code it shows:</p>
          <p class="mono" id="otp-secret"></p>
          <p class="mono muted" id="otp-url"></p>
          <div class="row">
            <input id="otp-code" inputmode="numeric" maxlength="6" placeholder="6-digit code" style="width:160px">
            <button class="btn" id="otp-enable">Enable one-time codes</button>
          </div>
        </div>
      </div>

      <h2>Admins & roles</h2>
      <div class="panel table-wrap"><table>
        <tr><th>Email</th><th>Role</th><th>One-time code</th><th>Since</th></tr>
        ${d.admins.map((a) => `<tr><td>${esc(a.email)}</td><td><span class="badge">${esc(a.role)}</span></td>
          <td>${a.otpEnabled ? "on" : "off"}</td><td>${esc(fmtDate(a.createdAt))}</td></tr>`).join("")}
      </table></div>
      ${me.role === "owner" ? `<div class="panel">
        <h2 style="margin-top:0">Add an admin</h2>
        <div class="row">
          <input class="grow" type="email" id="adm-email" placeholder="Email">
          <input class="grow" type="password" id="adm-password" placeholder="Password (8+ characters)">
          <select id="adm-role" style="width:auto"><option value="admin">Admin</option><option value="viewer">Viewer (read-only)</option></select>
          <button class="btn" id="adm-add">Add</button>
        </div>
      </div>` : ""}

      <h2>Exports (CSV)</h2>
      <div class="row">
        ${["users", "payments", "notifications", "audit"].map((t) => `<a class="btn-ghost" style="text-decoration:none" href="/api/export/${t}.csv">Download ${t}.csv</a>`).join("")}
      </div>

      <h2>Crash reports</h2>
      ${d.crashes.length ? `<div class="panel table-wrap"><table>
        <tr><th>When</th><th>Version</th><th>Message</th></tr>
        ${d.crashes.map((c) => `<tr><td>${esc(fmtDate(c.createdAt))}</td><td>${esc(c.appVersion || "—")}</td>
          <td>${esc(c.message)}${c.stack ? `<br><span class="muted mono">${esc(c.stack.slice(0, 300))}</span>` : ""}</td></tr>`).join("")}
      </table></div>`
      : emptyState("No crash reports", "The app does not send crash reports yet. The ingestion endpoint (POST /api/app/crash) is ready for that app update.")}

      <h2>Audit log</h2>
      ${d.audit.length ? `<div class="panel table-wrap"><table>
        <tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr>
        ${d.audit.map((a) => `<tr><td>${esc(fmtDate(a.createdAt))}</td><td>${esc(a.actor)}</td>
          <td><span class="badge">${esc(a.action)}</span></td><td>${esc(a.detail)}</td></tr>`).join("")}
      </table></div>`
      : emptyState("Nothing in the audit log yet", "Every admin action — logins, premium grants, sends, exports — is recorded here.")}`;

    $("#otp-setup").addEventListener("click", async () => {
      try {
        const r = await api("/auth/otp/setup", { method: "POST", body: { password: $("#otp-password").value } });
        $("#otp-enrol").hidden = false;
        $("#otp-secret").textContent = r.secret;
        $("#otp-url").textContent = r.otpauthUrl;
      } catch (err) { toast(err.message); }
    });
    $("#otp-enable").addEventListener("click", async () => {
      try {
        await api("/auth/otp/enable", { method: "POST", body: { code: $("#otp-code").value } });
        toast("One-time codes are on. You'll be asked for a code at next sign-in.");
        go("system");
      } catch (err) { toast(err.message); }
    });
    $("#otp-disable").addEventListener("click", async () => {
      try {
        await api("/auth/otp/disable", { method: "POST", body: { password: $("#otp-password").value } });
        toast("One-time codes turned off");
        go("system");
      } catch (err) { toast(err.message); }
    });
    const addBtn = $("#adm-add");
    if (addBtn) addBtn.addEventListener("click", async () => {
      try {
        await api("/system/admins", {
          method: "POST",
          body: { email: $("#adm-email").value, password: $("#adm-password").value, role: $("#adm-role").value },
        });
        toast("Admin added"); go("system");
      } catch (err) { toast(err.message); }
    });
  },
};

// ---------------- Boot ----------------
api("/auth/me")
  .then(() => showApp())
  .catch(() => showLogin());
