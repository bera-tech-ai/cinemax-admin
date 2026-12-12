"use strict";
// Cinemax Admin SPA. Every number comes from the API; sections with no data
// yet show honest empty states instead of invented stats.

const SECTION_GROUPS = [
  ["Main", [
    ["overview", "Overview"],
    ["devices", "Devices"],
    ["live", "Live now"],
    ["users", "Users"],
    ["money", "Money"],
    ["notifications", "Notifications"],
  ]],
  ["Content & growth", [
    ["content", "Content"],
    ["app-control", "App control"],
    ["analytics", "Analytics"],
    ["growth", "Growth"],
    ["moderation", "Moderation"],
    ["automation", "Automation"],
    ["experiments", "Experiments"],
  ]],
  ["System", [
    ["health", "Health"],
    ["support", "Support"],
    ["fraud", "Fraud"],
    ["api-customers", "API customers"],
    ["developer", "Developer"],
    ["system", "System"],
    ["settings", "Settings"],
  ]],
];
const SECTIONS = SECTION_GROUPS.flatMap(([, items]) => items);
// Phone bottom tab bar: the four sections Bera opens most, plus "More"
// which opens a sheet listing every section grouped. No sideways scroll.
const TAB_SECTIONS = ["overview", "devices", "notifications", "users"];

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

// In-page two-tap confirmation. The native confirm dialog is silently suppressed
// (returns false, no dialog) by automated browsers and by in-app
// browsers like WhatsApp's — which made "Send now" look dead. First tap
// arms the button, second tap within 6s runs the action.
function armConfirm(btn, armedLabel, action) {
  btn.addEventListener("click", async () => {
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.dataset.label = btn.textContent;
      btn.textContent = armedLabel;
      btn.classList.add("btn-danger");
      clearTimeout(btn._armT);
      btn._armT = setTimeout(() => {
        btn.dataset.armed = "";
        btn.textContent = btn.dataset.label;
        btn.classList.remove("btn-danger");
      }, 6000);
      return;
    }
    clearTimeout(btn._armT);
    btn.dataset.armed = "";
    await action(btn);
  });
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
  nav.innerHTML = SECTION_GROUPS.map(
    ([group, items]) =>
      `<div class="group">${group}</div>` +
      items.map(([id, label]) => `<button data-section="${id}">${label}</button>`).join("")
  ).join("");
  nav.querySelectorAll("button").forEach((btn) =>
    btn.addEventListener("click", () => go(btn.dataset.section))
  );
  buildTabbar();
  go(location.hash.replace("#", "") || "overview");
}

function buildTabbar() {
  const labelOf = (id) => (SECTIONS.find(([s]) => s === id) || [id, id])[1];
  const tabbar = $("#tabbar");
  tabbar.innerHTML =
    TAB_SECTIONS.map(
      (id) => `<button data-section="${id}"><span class="tab-dot"></span>${esc(labelOf(id))}</button>`
    ).join("") +
    `<button data-more="1"><span class="tab-dot"></span>More</button>`;
  tabbar.querySelectorAll("button[data-section]").forEach((btn) =>
    btn.addEventListener("click", () => go(btn.dataset.section))
  );
  tabbar.querySelector("button[data-more]").addEventListener("click", openMore);

  const moreNav = $("#more-nav");
  moreNav.innerHTML = SECTION_GROUPS.map(
    ([group, items]) =>
      `<div class="group">${group}</div>` +
      items.map(([id, label]) => `<button data-section="${id}">${label}</button>`).join("")
  ).join("");
  moreNav.querySelectorAll("button").forEach((btn) =>
    btn.addEventListener("click", () => {
      closeMore();
      go(btn.dataset.section);
    })
  );
}

function openMore() {
  $("#more-backdrop").hidden = false;
  $("#more-sheet").hidden = false;
  document.body.classList.add("sheet-open");
}
function closeMore() {
  $("#more-backdrop").hidden = true;
  $("#more-sheet").hidden = true;
  document.body.classList.remove("sheet-open");
}
$("#more-close").addEventListener("click", closeMore);
$("#more-backdrop").addEventListener("click", closeMore);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMore();
});

function go(section) {
  if (!SECTIONS.some(([id]) => id === section)) section = "overview";
  location.hash = section;
  document.querySelectorAll("#nav button, #more-nav button").forEach((b) =>
    b.classList.toggle("active", b.dataset.section === section)
  );
  document.querySelectorAll("#tabbar button[data-section]").forEach((b) =>
    b.classList.toggle("active", b.dataset.section === section)
  );
  // "More" lights up when the current section lives in the sheet.
  const moreBtn = document.querySelector("#tabbar button[data-more]");
  if (moreBtn) moreBtn.classList.toggle("active", !TAB_SECTIONS.includes(section));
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

async function logout() {
  closeMore();
  await api("/auth/logout", { method: "POST" }).catch(() => {});
  location.hash = "";
  showLogin();
}
$("#logout-btn").addEventListener("click", logout);
$("#more-logout-btn").addEventListener("click", logout);

// ---------------- Sections ----------------
const RENDER = {
  async overview(main) {
    const d = await api("/overview");
    const s = d.stats;
    const subs = d.subscribers.configured
      ? statCard("Push subscribers", d.subscribers.messageablePlayers,
          `${d.subscribers.records ?? d.subscribers.players} records · ${d.subscribers.uniquePhones ?? d.subscribers.players} phones${d.subscribers.duplicatesMerged ? ` (${d.subscribers.duplicatesMerged} duplicate${d.subscribers.duplicatesMerged === 1 ? "" : "s"} merged)` : ""}`)
      : statCard("Push subscribers", "—", "Paste the OneSignal key in Settings to see the real count");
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
        ${statCard("New signups (7 days)", s.signups7d ?? 0)}
        ${statCard("Premium expiring (7 days)", s.premiumExpiring7d ?? 0)}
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
      <p class="sub">M-Pesa premium payments from the app.${d.payheroConfigured ? "" : " PayHero is not set yet (add it in Settings), so no M-Pesa prompt can be sent — records will still appear here once accounts launch."}</p>
      <div class="cards">
        ${statCard("Revenue", kes(t.revenueKes))}
        ${statCard("Successful", t.success)}
        ${statCard("Failed", t.failed)}
        ${statCard("Pending", t.pending)}
        ${statCard("Refunded", t.refunded)}
      </div>
      ${d.revenueByPlan?.length ? `<h2>Revenue by plan</h2><div class="cards">${d.revenueByPlan.map((r) => statCard(r.plan, kes(r.revenueKes))).join("")}</div>` : ""}
      ${d.premiumExpiring?.length ? `<h2>Premium expiring within 7 days</h2><div class="panel table-wrap"><table>
        <tr><th>User</th><th>Expires</th></tr>
        ${d.premiumExpiring.map((u) => `<tr><td>${esc(u.email)}</td><td>${esc(fmtDate(u.premiumUntil))}</td></tr>`).join("")}
      </table></div>` : ""}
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
    main.querySelectorAll("[data-refund]").forEach((b) =>
      armConfirm(b, "Tap again: refund + revoke premium (M-Pesa reversal is manual)", async () => {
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
        ? `Subscribers: <strong>${d.subscribers.configured ? d.subscribers.messageablePlayers : "—"}</strong> phones (duplicate records merged, so nobody is counted twice).`
        : `<strong>ONESIGNAL_REST_API_KEY is not set</strong> — you can compose and save drafts, but sending stays off until you paste the key in Settings (no redeploy).`}</p>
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
    main.querySelectorAll("[data-send]").forEach((b) =>
      armConfirm(b, "Tap again to send to real phones", async () => {
        b.disabled = true;
        b.textContent = "Sending…";
        try {
          await api(`/notifications/${b.dataset.send}/send`, { method: "POST" });
          toast("Push sent");
        } catch (err) { toast(err.message); }
        go("notifications");
      }));
  },

  async content(main) {
    const d = await api("/content");
    const kindLabel = { feature: "Featured", pin_drama: "Pinned drama", hide: "Hidden", kids_hide: "Hidden from Kids", age_gate: "Age-gated" };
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
            <option value="kids_hide">Hide from Kids</option>
            <option value="age_gate">Age-gate title</option>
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
    const colBox = document.createElement("div");
    colBox.innerHTML = `<h2>Collections & scheduling</h2>
      <div class="panel">
        <div class="row">
          <input class="grow" id="col-name" placeholder="Collection e.g. Weekend picks">
          <input class="grow" id="col-titles" placeholder="Title IDs, comma-separated">
        </div>
        <div class="row" style="margin-top:10px">
          <label>Starts<input type="datetime-local" id="col-start"></label>
          <label>Ends<input type="datetime-local" id="col-end"></label>
          <button class="btn" id="col-add">Create collection</button>
        </div>
        <p class="sub">Published to the app via /api/app/config inside its schedule window.</p>
      </div><div id="col-list"></div>`;
    main.appendChild(colBox);
    const loadCollections = async () => {
      const cd = await api("/collections");
      const box = $("#col-list");
      box.innerHTML = cd.collections.length ? `<div class="panel table-wrap"><table>
        <tr><th>Collection</th><th>Titles</th><th>Schedule</th><th>Status</th><th></th></tr>
        ${cd.collections.map((c) => `<tr><td><strong>${esc(c.name)}</strong></td>
          <td>${(c.titleIds || []).length}</td>
          <td>${esc(fmtDate(c.startsAt))} → ${esc(fmtDate(c.endsAt))}</td>
          <td><span class="badge ${c.active ? "ok" : "draft"}">${c.active ? "on" : "off"}</span></td>
          <td><div class="actions">
            <button class="btn-ghost btn-small" data-col-toggle="${c.id}" data-active="${c.active}">${c.active ? "Turn off" : "Turn on"}</button>
            <button class="btn-danger btn-small" data-col-del="${c.id}">Delete</button>
          </div></td></tr>`).join("")}
      </table></div>` : emptyState("No collections yet", "Curate one above — Weekend picks, Kenyan favourites, a Friday banner that expires Sunday.");
      box.querySelectorAll("[data-col-toggle]").forEach((b) => b.addEventListener("click", async () => {
        await api(`/collections/${b.dataset.colToggle}/active`, { method: "POST", body: { active: b.dataset.active !== "true" } });
        loadCollections();
      }));
      box.querySelectorAll("[data-col-del]").forEach((b) => b.addEventListener("click", async () => {
        await api(`/collections/${b.dataset.colDel}`, { method: "DELETE" }); loadCollections();
      }));
    };
    $("#col-add").addEventListener("click", async () => {
      try {
        await api("/collections", { method: "POST", body: {
          name: $("#col-name").value, titleIds: $("#col-titles").value,
          startsAt: $("#col-start").value ? new Date($("#col-start").value).toISOString() : "",
          endsAt: $("#col-end").value ? new Date($("#col-end").value).toISOString() : "",
        }});
        toast("Collection created"); loadCollections();
      } catch (err) { toast(err.message); }
    });
    loadCollections().catch(() => {});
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
    const festive = c.festiveTheme || { enabled: true, intensity: "medium" };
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
      <div class="panel">
        <h2 style="margin-top:0">Festive theme</h2>
        <p class="sub">Christmas decoration in the app. Published via /api/app/config; turn it off here any time and the app drops it on its next config check.</p>
        <label class="switch"><input type="checkbox" id="ac-festive-enabled" ${festive.enabled ? "checked" : ""}> Show Christmas decoration</label>
        <label>Decoration intensity
          <select id="ac-festive-intensity">
            ${[["light", "Light — subtle touches"], ["medium", "Medium — balanced"], ["full", "Full — all-out festive"]]
              .map(([v, label]) => `<option value="${v}" ${festive.intensity === v ? "selected" : ""}>${label}</option>`).join("")}
          </select>
        </label>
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
          festiveTheme: {
            enabled: $("#ac-festive-enabled").checked,
            intensity: $("#ac-festive-intensity").value,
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
        ${statCard("Retention 1d / 7d / 30d", `${s.retention?.day1 ?? 0} / ${s.retention?.day7 ?? 0} / ${s.retention?.day30 ?? 0}`, "Users still active after joining")}
      </div>
      ${d.retentionNote ? emptyState("No analytics yet", d.retentionNote) : `
      <h2>Most watched</h2>
      <div class="panel table-wrap"><table><tr><th>Title</th><th>Views</th></tr>
        ${s.mostWatched.map((w) => `<tr><td>${esc(w.titleName)}</td><td>${w.views}</td></tr>`).join("") || '<tr><td colspan="2" class="muted">No watches recorded yet</td></tr>'}
      </table></div>
      <h2>Most shared to WhatsApp</h2>
      <div class="panel table-wrap"><table><tr><th>Title</th><th>Shares</th></tr>
        ${(s.topShared || []).map((w) => `<tr><td>${esc(w.titleName)}</td><td>${w.shares}</td></tr>`).join("") || '<tr><td colspan="2" class="muted">No shares recorded yet</td></tr>'}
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
      ${d.topShared?.length ? `<h2>Most shared titles</h2><div class="panel table-wrap"><table>
        <tr><th>Title</th><th>Shares</th></tr>
        ${d.topShared.map((w) => `<tr><td>${esc(w.titleName)}</td><td>${w.shares}</td></tr>`).join("")}
      </table></div>` : ""}
      <h2>Referrals</h2>
      ${d.referrals?.length ? `<div class="panel table-wrap"><table>
        <tr><th>Code</th><th>Referrer</th><th>Referred</th><th>When</th></tr>
        ${d.referrals.map((r) => `<tr><td class="mono">${esc(r.code)}</td><td>${esc(r.referrerUserId || "—")}</td>
          <td>${esc(r.referredUserId || "—")}</td><td>${esc(fmtDate(r.createdAt))}</td></tr>`).join("")}
      </table></div>` : emptyState("No referrals yet", "Referral signups appear here once accounts launch (POST /api/app/referral is ready).")}
      <h2>Promo codes</h2>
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
  async devices(main) {
    const d = await api("/devices");
    if (!d.configured) {
      main.innerHTML = `<h1>Connected devices</h1>
        <p class="sub">Every phone with Cinemax installed and registered for notifications, live from OneSignal.</p>
        ${emptyState("OneSignal key not set yet", "Open Settings, paste your OneSignal REST API key and save. Your connected phones will list here immediately — model, country, subscribed state and last active. No redeploy needed.")}
        <div class="row"><button class="btn" id="d-settings">Open Settings</button></div>`;
      $("#d-settings").addEventListener("click", () => go("settings"));
      return;
    }
    const ago = (iso) => {
      if (!iso) return "—";
      const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
      if (mins < 1) return "just now";
      if (mins < 60) return mins + " min ago";
      if (mins < 1440) return Math.floor(mins / 60) + " h ago";
      return Math.floor(mins / 1440) + " d ago";
    };
    main.innerHTML = `
      <h1>Connected devices</h1>
      <p class="sub">Live from OneSignal (app <span class="mono">${esc(d.onesignalAppId)}</span>). One row per phone — duplicate records for the same phone (reinstalls, token changes) are merged, so nobody is counted twice.</p>
      ${d.error ? emptyState("Could not load devices", d.error) : ""}
      <div class="cards">
        ${statCard("Connected phones", d.total, `${d.records ?? d.total} records in OneSignal${d.duplicatesMerged ? ` · ${d.duplicatesMerged} duplicate${d.duplicatesMerged === 1 ? "" : "s"} merged` : " · no duplicates"}`)}
        ${statCard("Subscribed to push", d.subscribed)}
        ${statCard("Never subscribed", d.neverSubscribed, "Installed but notifications not allowed")}
        ${statCard("Countries", d.byCountry.length, d.byCountry.map((c) => `${c.country} ${c.devices}`).join(" · "))}
      </div>
      <div class="row"><button class="btn-ghost" id="d-refresh">Refresh</button></div>
      ${d.devices.length ? `<div class="panel table-wrap"><table>
        <tr><th>Phone</th><th>Country</th><th>Push</th><th>App</th><th>Last active</th><th>Sessions</th></tr>
        ${d.devices.map((x) => `<tr>
          <td><span class="device-name">${esc(x.modelName || x.model)}</span>${x.recordCount > 1 ? ` <span class="badge merged">${x.recordCount} records merged</span>` : ""}<div class="device-code">${esc(x.model)} · ${esc(x.platform)}${x.osVersion ? " " + esc(x.osVersion) : ""}</div></td>
          <td>${esc(x.country || "—")}</td>
          <td><span class="badge ${x.subscribed ? "ok" : "draft"}">${x.subscribed ? "subscribed" : "not subscribed"}</span></td>
          <td>${esc(x.appVersion || "—")}</td>
          <td>${esc(ago(x.lastActiveAt))}<br><span class="muted">${esc(fmtDate(x.lastActiveAt))}</span></td>
          <td>${x.sessionCount}</td>
        </tr>`).join("")}
      </table></div>
      <h2>Devices & regions</h2>
      <div class="cards">
        ${statCard("By country", d.byCountry.map((c) => `${c.country}: ${c.devices}`).join(" · ") || "—")}
        ${statCard("By phone model", d.byModel.map((c) => `${c.model}: ${c.devices}`).join(" · ") || "—")}
        ${statCard("By platform", d.byPlatform.map((c) => `${c.platform}: ${c.devices}`).join(" · ") || "—")}
        ${statCard("By app version", d.byAppVersion.map((c) => `${c.version}: ${c.devices}`).join(" · ") || "—")}
      </div>`
      : emptyState("No devices registered yet", "Phones appear here once the app is opened with notifications allowed.")}`;
    $("#d-refresh").addEventListener("click", () => go("devices"));
  },

  async live(main) {
    const d = await api("/live");
    main.innerHTML = `
      <h1>Live now</h1>
      <p class="sub">Last ${d.windowMinutes} minutes.</p>
      <div class="cards">
        ${statCard("Watching now", d.watchingNow.reduce((s, w) => s + w.viewers, 0))}
        ${statCard("Active devices", d.activeDevices.length, d.devicesConfigured ? "OneSignal last-active" : "Set OneSignal key in Settings")}
        ${statCard("Events", d.recentEvents.length)}
      </div>
      ${d.note ? emptyState("Nothing live yet", d.note) : ""}
      ${d.watchingNow.length ? `<h2>Watching</h2><div class="panel table-wrap"><table>
        <tr><th>Title</th><th>Viewers</th></tr>
        ${d.watchingNow.map((w) => `<tr><td>${esc(w.titleName)}</td><td>${w.viewers}</td></tr>`).join("")}
      </table></div>` : ""}
      ${d.activeDevices.length ? `<h2>Active devices</h2><div class="panel table-wrap"><table>
        <tr><th>Phone</th><th>Country</th><th>Last active</th></tr>
        ${d.activeDevices.map((x) => `<tr><td><span class="device-name">${esc(x.modelName || x.model)}</span><div class="device-code">${esc(x.model)}</div></td><td>${esc(x.country || "—")}</td><td>${esc(fmtDate(x.lastActiveAt))}</td></tr>`).join("")}
      </table></div>` : ""}
      <div class="row" style="margin-top:16px"><button class="btn-ghost" id="l-refresh">Refresh</button></div>`;
    $("#l-refresh").addEventListener("click", () => go("live"));
  },

  async moderation(main) {
    const d = await api("/moderation");
    main.innerHTML = `
      <h1>Moderation</h1>
      <p class="sub">${esc(d.note)}</p>
      <h2>Reported content</h2>
      ${d.reports.length ? `<div class="panel table-wrap"><table>
        <tr><th>When</th><th>Kind</th><th>Reason</th><th>Status</th><th></th></tr>
        ${d.reports.map((r) => `<tr><td>${esc(fmtDate(r.createdAt))}</td><td>${esc(r.kind)}</td>
          <td>${esc(r.reason)}</td><td><span class="badge">${esc(r.status)}</span></td>
          <td>${r.status === "open" ? `<button class="btn btn-small" data-resolve="${r.id}">Resolve</button>` : ""}</td></tr>`).join("")}
      </table></div>` : emptyState("No reports", "User reports land here once comments launch.")}
      <h2>Blocked words</h2>
      <div class="panel">
        <label>One per line or comma-separated<textarea id="mod-words" placeholder="word1, word2">${esc(d.blockedWords.join(", "))}</textarea></label>
        <div class="row" style="margin-top:12px"><button class="btn" id="mod-save">Save blocked words</button></div>
      </div>`;
    $("#mod-save").addEventListener("click", async () => {
      await api("/moderation/blocked-words", { method: "POST", body: { words: $("#mod-words").value } });
      toast("Blocked words saved"); go("moderation");
    });
    main.querySelectorAll("[data-resolve]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/moderation/${b.dataset.resolve}/resolve`, { method: "POST", body: { status: "resolved" } });
      go("moderation");
    }));
  },

  async automation(main) {
    const d = await api("/automation");
    main.innerHTML = `
      <h1>Automation</h1>
      <p class="sub">${esc(d.note)}</p>
      <div class="cards">
        ${statCard("Premium expiring (7 days)", d.signals.premiumExpiring7d)}
        ${statCard("Inactive 7+ days", d.signals.inactive7d)}
        ${statCard("Total accounts", d.signals.totalUsers)}
      </div>
      <div class="panel">
        <h2 style="margin-top:0">New rule</h2>
        <div class="row">
          <select id="a-kind" class="grow">
            ${Object.entries(d.kinds).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join("")}
          </select>
          <button class="btn" id="a-add">Add rule</button>
        </div>
      </div>
      ${d.rules.length ? `<div class="panel table-wrap"><table>
        <tr><th>Rule</th><th>Status</th><th>Runs</th><th>Last run</th><th></th></tr>
        ${d.rules.map((r) => `<tr><td><strong>${esc(r.label)}</strong></td>
          <td><span class="badge ${r.active ? "ok" : "draft"}">${r.active ? "on" : "off"}</span></td>
          <td>${r.runs || 0}</td><td>${esc(fmtDate(r.lastRunAt))}</td>
          <td><div class="actions">
            <button class="btn btn-small" data-run="${r.id}">Run → draft</button>
            <button class="btn-ghost btn-small" data-toggle="${r.id}" data-active="${r.active}">${r.active ? "Turn off" : "Turn on"}</button>
          </div></td></tr>`).join("")}
      </table></div>` : emptyState("No automation rules yet", "Add one above — new episode, win-back, premium expiry or continue-watching.")}`;
    $("#a-add").addEventListener("click", async () => {
      await api("/automation", { method: "POST", body: { kind: $("#a-kind").value } });
      toast("Rule added"); go("automation");
    });
    main.querySelectorAll("[data-run]").forEach((b) => b.addEventListener("click", async () => {
      const r = await api(`/automation/${b.dataset.run}/run`, { method: "POST" });
      toast(r.note); go("notifications");
    }));
    main.querySelectorAll("[data-toggle]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/automation/${b.dataset.toggle}/active`, { method: "POST", body: { active: b.dataset.active !== "true" } });
      go("automation");
    }));
  },

  async experiments(main) {
    const d = await api("/experiments");
    main.innerHTML = `
      <h1>Experiments & feature flags</h1>
      <p class="sub">${esc(d.note)}</p>
      <div class="panel">
        <h2 style="margin-top:0">Set a flag</h2>
        <div class="row">
          <input class="grow" id="f-key" placeholder="flag_key e.g. new_home">
          <input id="f-rollout" type="number" min="0" max="100" value="100" style="width:110px" title="Rollout %">
          <label class="switch"><input type="checkbox" id="f-enabled" checked> Enabled</label>
          <button class="btn" id="f-save">Save flag</button>
        </div>
        <label style="margin-top:10px">Description<input id="f-desc" placeholder="What this flag controls"></label>
      </div>
      ${d.flags.length ? `<div class="panel table-wrap"><table>
        <tr><th>Flag</th><th>State</th><th>Rollout</th><th></th></tr>
        ${d.flags.map((f) => `<tr><td><strong class="mono">${esc(f.key)}</strong><br><span class="muted">${esc(f.description || "")}</span></td>
          <td><span class="badge ${f.enabled ? "ok" : "draft"}">${f.enabled ? "enabled" : "disabled"}</span></td>
          <td>${f.rolloutPercent}%</td>
          <td><button class="btn-danger btn-small" data-del="${f.id}">Delete</button></td></tr>`).join("")}
      </table></div>` : emptyState("No flags yet", "Create one above to A/B test or stage a feature to part of your users.")}`;
    $("#f-save").addEventListener("click", async () => {
      try {
        await api("/experiments", { method: "POST", body: {
          key: $("#f-key").value, description: $("#f-desc").value,
          enabled: $("#f-enabled").checked, rolloutPercent: Number($("#f-rollout").value),
        }});
        toast("Flag saved"); go("experiments");
      } catch (err) { toast(err.message); }
    });
    main.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/experiments/${b.dataset.del}`, { method: "DELETE" }); go("experiments");
    }));
  },

  async support(main) {
    const d = await api("/support");
    main.innerHTML = `
      <h1>Support</h1>
      <p class="sub">${esc(d.note)}</p>
      <h2>Inbox</h2>
      ${d.tickets.length ? d.tickets.map((t) => `<div class="panel">
        <strong>${esc(t.email || "App user")}</strong> <span class="badge">${esc(t.status)}</span>
        <span class="muted">${esc(fmtDate(t.createdAt))}</span>
        <p>${esc(t.message)}</p>
        ${t.reply ? `<p class="muted">Your reply: ${esc(t.reply)}</p>` : ""}
        <div class="row"><input class="grow" id="reply-${t.id}" placeholder="Reply…">
        <button class="btn btn-small" data-reply="${t.id}">Send reply</button></div>
      </div>`).join("") : emptyState("No support messages yet", "In-app help messages land here once the app help screen ships.")}
      <h2>FAQ editor</h2>
      <div class="panel">
        <label>Question<input id="faq-q" placeholder="How do I download a movie?"></label>
        <label>Answer<textarea id="faq-a" placeholder="Open the movie, tap Download…"></textarea></label>
        <div class="row" style="margin-top:12px"><button class="btn" id="faq-add">Add FAQ</button></div>
      </div>
      ${d.faq.length ? `<div class="panel table-wrap"><table>
        <tr><th>Question</th><th>Answer</th><th></th></tr>
        ${d.faq.map((f) => `<tr><td><strong>${esc(f.question)}</strong></td><td>${esc(f.answer)}</td>
          <td><button class="btn-danger btn-small" data-faq-del="${f.id}">Delete</button></td></tr>`).join("")}
      </table></div>` : ""}`;
    $("#faq-add").addEventListener("click", async () => {
      try {
        await api("/support/faq", { method: "POST", body: { question: $("#faq-q").value, answer: $("#faq-a").value } });
        toast("FAQ published to the app config"); go("support");
      } catch (err) { toast(err.message); }
    });
    main.querySelectorAll("[data-reply]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/support/${b.dataset.reply}/reply`, { method: "POST",
        body: { reply: document.querySelector(`#reply-${b.dataset.reply}`).value, status: "answered" } });
      toast("Reply saved"); go("support");
    }));
    main.querySelectorAll("[data-faq-del]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/support/faq/${b.dataset.faqDel}`, { method: "DELETE" }); go("support");
    }));
  },

  async fraud(main) {
    const d = await api("/fraud");
    main.innerHTML = `
      <h1>Fraud & abuse</h1>
      <p class="sub">${esc(d.note)}</p>
      <div class="cards">
        ${statCard("Banned users", d.bannedUsers.length)}
        ${statCard("Repeat-payment phones", d.repeatPhones.length)}
        ${statCard("Repeated failures", d.failedPhones.length)}
        ${statCard("Refunded payments", d.refunded.length)}
      </div>
      ${d.bannedUsers.length ? `<h2>Banned</h2><div class="panel table-wrap"><table>
        <tr><th>User</th><th>Plan</th><th>Joined</th></tr>
        ${d.bannedUsers.map((u) => `<tr><td>${esc(u.email)}</td><td>${esc(u.plan)}</td><td>${esc(fmtDate(u.createdAt))}</td></tr>`).join("")}
      </table></div>` : ""}
      ${d.repeatPhones.length ? `<h2>Phones with 3+ payments</h2><div class="panel table-wrap"><table>
        <tr><th>Phone</th><th>Payments</th></tr>
        ${d.repeatPhones.map((p) => `<tr><td>${esc(p.phone)}</td><td>${p.payments}</td></tr>`).join("")}
      </table></div>` : ""}
      ${d.failedPhones.length ? `<h2>Phones with repeated failed payments</h2><div class="panel table-wrap"><table>
        <tr><th>Phone</th><th>Failures</th></tr>
        ${d.failedPhones.map((p) => `<tr><td>${esc(p.phone)}</td><td>${p.failures}</td></tr>`).join("")}
      </table></div>` : ""}`;
  },

  async developer(main) {
    const d = await api("/developer");
    main.innerHTML = `
      <h1>Developer</h1>
      <p class="sub">${esc(d.note)}</p>
      <div class="cards">${statCard("Webhook", d.webhookSet ? "Set" : "Not set", "Set WEBHOOK_URL in Settings")}</div>
      <div class="row"><button class="btn-ghost" id="wh-test">Send test webhook</button></div>
      <h2>Changelog</h2>
      <div class="panel">
        <div class="row">
          <input id="cl-version" placeholder="Version e.g. 1.3.22" style="width:180px">
          <input class="grow" id="cl-notes" placeholder="What's new…">
          <button class="btn" id="cl-add">Publish</button>
        </div>
      </div>
      ${d.changelog.length ? `<div class="panel table-wrap"><table>
        <tr><th>Version</th><th>Notes</th><th>When</th></tr>
        ${d.changelog.map((c) => `<tr><td><strong>${esc(c.version)}</strong></td><td>${esc(c.notes)}</td><td>${esc(fmtDate(c.createdAt))}</td></tr>`).join("")}
      </table></div>` : emptyState("No changelog entries yet", "Publish one above; the app reads it from /api/app/config.")}`;
    $("#cl-add").addEventListener("click", async () => {
      try {
        await api("/developer/changelog", { method: "POST",
          body: { version: $("#cl-version").value, notes: $("#cl-notes").value } });
        toast("Changelog published"); go("developer");
      } catch (err) { toast(err.message); }
    });
    $("#wh-test").addEventListener("click", async () => {
      try {
        const r = await api("/developer/webhook-test", { method: "POST" });
        toast(`Webhook answered HTTP ${r.status}`);
      } catch (err) { toast(err.message); }
    });
  },

  async settings(main) {
    const d = await api("/settings");
    const owner = me.role === "owner";
    main.innerHTML = `
      <h1>Settings</h1>
      <p class="sub">${esc(d.note)}</p>
      ${owner ? "" : emptyState("Owner only", "Only the owner account can change settings. You can see what is set below.")}
      ${d.settings.map((s) => `<div class="panel">
        <strong>${esc(s.label)}</strong>
        <span class="badge ${s.set ? "ok" : "draft"}">${s.set ? "set" : "not set"}</span>
        ${s.set ? `<span class="muted mono">${esc(s.masked)}</span> <span class="muted">from ${esc(s.source)}</span>` : ""}
        <p class="sub" style="margin:6px 0 10px">${esc(s.help)}${s.updatedAt ? ` Last saved ${esc(fmtDate(s.updatedAt))} by ${esc(s.updatedBy || "")}.` : ""}</p>
        ${owner ? `<div class="row">
          <input class="grow" id="set-${s.key}" type="${s.secret ? "password" : "text"}"
            placeholder="${s.secret ? (s.set ? "Paste a new value to replace it" : "Paste value here") : "Value"}"
            value="${s.secret ? "" : esc(s.value || "")}" autocomplete="off">
          <button class="btn btn-small" data-save="${s.key}">Save</button>
          ${s.source === "dashboard" ? `<button class="btn-ghost btn-small" data-clear="${s.key}">Clear</button>` : ""}
        </div>` : ""}
      </div>`).join("")}`;
    main.querySelectorAll("[data-save]").forEach((b) => b.addEventListener("click", async () => {
      const key = b.dataset.save;
      const value = document.querySelector(`#set-${key}`).value.trim();
      if (!value) { toast("Paste a value first"); return; }
      b.disabled = true;
      try {
        await api(`/settings/${key}`, { method: "PUT", body: { value } });
        toast(`${key} saved — effective immediately`);
        go("settings");
      } catch (err) { toast(err.message); b.disabled = false; }
    }));
    main.querySelectorAll("[data-clear]").forEach((b) =>
      armConfirm(b, "Tap again to clear", async () => {
        await api(`/settings/${b.dataset.clear}`, { method: "PUT", body: { value: "" } });
        toast("Cleared"); go("settings");
      }));
  },
};

// ---------------- Boot ----------------
api("/auth/me")
  .then(() => showApp())
  .catch(() => showLogin());
