"use strict";
// Credentials come from dashboard Settings (encrypted in DB), env as fallback,
// resolved by routes and passed in. No key = honest "not configured".
export interface OneSignalCreds { appId: string; restApiKey: string; }
const NOT_CONFIGURED = "OneSignal key is not set. Open Settings in this dashboard, paste the OneSignal REST API key and save — it switches on immediately, no redeploy.";

// OneSignal push sending. Wired and ready, but it only actually sends when
// Bera has set ONESIGNAL_REST_API_KEY himself. Without the key every send
// attempt returns an honest "not configured" error — nothing is faked.
export interface SendResult {
  ok: boolean;
  onesignalId: string | null;
  error: string | null;
  notConfigured?: boolean;
}

export interface PushOpts {
  title: string;
  body: string;
  audience: string; // all | premium | user
  targetUserId: string | null;
  deepLink: string | null;
}

// Audience targeting. Segment names proved unreliable on this app:
// "Subscribed Users" resolved to zero players ("All included players
// are not subscribed") despite 5 subscribed phones, and the app's
// dashboard segments are Total/Active/Engaged/Inactive Users — there
// is no segment name we can trust blind. So "all"/"premium" sends
// target the explicit subscription IDs of the subscribed players the
// dashboard already lists (include_subscription_ids, OneSignal's
// documented exact-device targeting). The segment payload remains
// only as a fallback if the players list can't be fetched.
export function buildPushPayload(
  appId: string,
  opts: PushOpts,
  subscriptionIds?: string[]
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    app_id: appId,
    headings: { en: opts.title },
    contents: { en: opts.body },
  };
  if (opts.deepLink) payload.url = opts.deepLink;

  if (opts.audience === "user" && opts.targetUserId) {
    // App must call OneSignal.login(userId) for this to reach one person.
    payload.include_aliases = { external_id: [opts.targetUserId] };
    payload.target_channel = "push";
  } else if (subscriptionIds && subscriptionIds.length) {
    payload.include_subscription_ids = subscriptionIds.slice(0, 2000);
  } else if (opts.audience === "premium") {
    payload.included_segments = ["Total Subscriptions"];
    payload.target_channel = "push";
    payload.filters = [{ field: "tag", key: "plan", relation: "=", value: "premium" }];
  } else {
    payload.included_segments = ["Total Subscriptions"];
    payload.target_channel = "push";
  }
  return payload;
}

// Subscribed player IDs for exact targeting. Returns null when the
// players list can't be fetched (caller falls back to segments), and
// [] when it was fetched but nobody subscribed matches the audience.
export async function subscribedPlayerIds(
  creds: OneSignalCreds,
  audience: string
): Promise<string[] | null> {
  try {
    const players = await fetchAllPlayers(creds);
    if (!players) return null;
    return players
      .filter((d) => d.subscribed && d.id)
      .filter((d) => audience !== "premium" || d.tags?.plan === "premium")
      .map((d) => d.id);
  } catch {
    return null;
  }
}

export async function sendPush(creds: OneSignalCreds, opts: PushOpts): Promise<SendResult> {
  if (!creds.restApiKey) {
    return { ok: false, onesignalId: null, notConfigured: true, error: NOT_CONFIGURED };
  }

  let subscriptionIds: string[] | undefined;
  if (!(opts.audience === "user" && opts.targetUserId)) {
    const ids = await subscribedPlayerIds(creds, opts.audience);
    if (ids !== null && ids.length === 0) {
      return {
        ok: false,
        onesignalId: null,
        error: opts.audience === "premium"
          ? "No subscribed premium phones in OneSignal yet — nothing to send to."
          : "No subscribed phones in OneSignal yet — nothing to send to.",
      };
    }
    if (ids && ids.length) subscriptionIds = ids;
  }
  const payload = buildPushPayload(creds.appId, opts, subscriptionIds);

  try {
    const res = await fetch("https://onesignal.com/api/v1/notifications", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${creds.restApiKey}`,
      },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.id) {
      return {
        ok: false,
        onesignalId: null,
        error: `OneSignal refused the send (HTTP ${res.status}): ${JSON.stringify(data.errors || data).slice(0, 300)}`,
      };
    }
    return { ok: true, onesignalId: String(data.id), error: null };
  } catch (err) {
    return { ok: false, onesignalId: null, error: `Could not reach OneSignal: ${(err as Error).message}` };
  }
}

// Subscriber counts — only when the REST key is available. Never invented.
export async function subscriberStats(creds: OneSignalCreds): Promise<
  { configured: false } | { configured: true; players: number; messageablePlayers: number }
> {
  if (!creds.restApiKey) return { configured: false };
  try {
    const res = await fetch(`https://onesignal.com/api/v1/apps/${creds.appId}`, {
      headers: { Authorization: `Basic ${creds.restApiKey}` },
    });
    if (!res.ok) return { configured: false };
    const data = (await res.json()) as Record<string, unknown>;
    return {
      configured: true,
      players: Number(data.players || 0),
      messageablePlayers: Number(data.messageable_players || 0),
    };
  } catch {
    return { configured: false };
  }
}

// ---------------- Connected devices (OneSignal players) ----------------

export interface DeviceRecord {
  id: string;
  model: string; // raw model code as OneSignal reports it, e.g. SM-A065F
  modelName: string; // friendly name, e.g. Samsung Galaxy A06
  recordCount: number; // OneSignal records merged into this one phone
  adId: string | null; // internal dedupe key, stripped before API response
  pushToken: string | null; // internal dedupe key, stripped before API response
  platform: string;
  osVersion: string | null;
  appVersion: string | null;
  country: string | null;
  language: string | null;
  subscribed: boolean;
  invalid: boolean;
  sessionCount: number;
  lastActiveAt: string | null;
  createdAt: string | null;
  externalId: string | null;
  tags: Record<string, string>;
}

const DEVICE_TYPES: Record<number, string> = {
  0: "iOS", 1: "Android", 2: "Amazon", 3: "Windows Phone", 4: "Chrome Web",
  5: "Chrome Web", 6: "Windows", 7: "Safari", 8: "Firefox", 9: "macOS",
  10: "Alexa", 11: "Email", 12: "Huawei", 13: "SMS", 14: "WhatsApp",
};

function unixToIso(v: unknown): string | null {
  const n = Number(v || 0);
  return n > 0 ? new Date(n * 1000).toISOString() : null;
}

function isInvalidIdentifier(v: unknown): boolean {
  // JSON API sends a boolean; CSV-style payloads send "t"/"f".
  return v === true || v === 1 || v === "t" || v === "true";
}


// ---------------- Friendly phone names ----------------
// OneSignal reports raw model codes (SM-A065F). Bera wants the name on the
// box. Explicit map for flagships/odd codes + Samsung family patterns
// (SM-A065x -> Galaxy A06, SM-A325x -> Galaxy A32); unknown codes pass
// through unchanged so nothing is ever mislabelled.
const MODEL_NAMES: Record<string, string> = {
  // Samsung Galaxy S / Note / Z
  "SM-G973": "Samsung Galaxy S10", "SM-G975": "Samsung Galaxy S10+",
  "SM-G970": "Samsung Galaxy S10e", "SM-G977": "Samsung Galaxy S10 5G",
  "SM-G980": "Samsung Galaxy S20", "SM-G981": "Samsung Galaxy S20 5G",
  "SM-G985": "Samsung Galaxy S20+", "SM-G986": "Samsung Galaxy S20+ 5G",
  "SM-G988": "Samsung Galaxy S20 Ultra",
  "SM-G991": "Samsung Galaxy S21", "SM-G996": "Samsung Galaxy S21+",
  "SM-G998": "Samsung Galaxy S21 Ultra", "SM-G990": "Samsung Galaxy S21 FE",
  "SM-S901": "Samsung Galaxy S22", "SM-S906": "Samsung Galaxy S22+",
  "SM-S908": "Samsung Galaxy S22 Ultra",
  "SM-S911": "Samsung Galaxy S23", "SM-S916": "Samsung Galaxy S23+",
  "SM-S918": "Samsung Galaxy S23 Ultra", "SM-S711": "Samsung Galaxy S23 FE",
  "SM-S921": "Samsung Galaxy S24", "SM-S926": "Samsung Galaxy S24+",
  "SM-S928": "Samsung Galaxy S24 Ultra", "SM-S721": "Samsung Galaxy S24 FE",
  "SM-S931": "Samsung Galaxy S25", "SM-S936": "Samsung Galaxy S25+",
  "SM-S938": "Samsung Galaxy S25 Ultra",
  "SM-N975": "Samsung Galaxy Note 10+", "SM-N976": "Samsung Galaxy Note 10+ 5G",
  "SM-N980": "Samsung Galaxy Note 20", "SM-N986": "Samsung Galaxy Note 20 Ultra",
  "SM-F711": "Samsung Galaxy Z Flip 3", "SM-F721": "Samsung Galaxy Z Flip 4",
  "SM-F731": "Samsung Galaxy Z Flip 5", "SM-F741": "Samsung Galaxy Z Flip 6",
  "SM-F926": "Samsung Galaxy Z Fold 3", "SM-F936": "Samsung Galaxy Z Fold 4",
  "SM-F946": "Samsung Galaxy Z Fold 5", "SM-F956": "Samsung Galaxy Z Fold 6",
  // Samsung tablets
  "SM-X710": "Samsung Galaxy Tab S9", "SM-X810": "Samsung Galaxy Tab S9+",
  "SM-X910": "Samsung Galaxy Tab S9 Ultra", "SM-X210": "Samsung Galaxy Tab A9+",
  "SM-X110": "Samsung Galaxy Tab A9",
  // Google Pixel (codename-style codes OneSignal sometimes reports)
  "Pixel 6": "Google Pixel 6", "Pixel 6a": "Google Pixel 6a",
  "Pixel 7": "Google Pixel 7", "Pixel 7a": "Google Pixel 7a",
  "Pixel 8": "Google Pixel 8", "Pixel 8a": "Google Pixel 8a",
  "Pixel 8 Pro": "Google Pixel 8 Pro", "Pixel 9": "Google Pixel 9",
  "Pixel 9 Pro": "Google Pixel 9 Pro",
  // Apple identifiers
  "iPhone14,5": "Apple iPhone 13", "iPhone14,2": "Apple iPhone 13 Pro",
  "iPhone14,3": "Apple iPhone 13 Pro Max", "iPhone15,2": "Apple iPhone 14 Pro",
  "iPhone15,3": "Apple iPhone 14 Pro Max", "iPhone15,4": "Apple iPhone 15",
  "iPhone15,5": "Apple iPhone 15 Plus", "iPhone16,1": "Apple iPhone 15 Pro",
  "iPhone16,2": "Apple iPhone 15 Pro Max", "iPhone17,3": "Apple iPhone 16",
  "iPhone17,1": "Apple iPhone 16 Pro", "iPhone17,2": "Apple iPhone 16 Pro Max",
};

export function friendlyModelName(model: string): string {
  const raw = String(model || "").trim();
  if (!raw || raw === "Unknown device") return "Unknown device";
  // Explicit map, matching on the code prefix so regional suffixes
  // (SM-A065F / SM-G973U / SM-A325N) all resolve.
  for (const [code, name] of Object.entries(MODEL_NAMES)) {
    if (raw === code || raw.startsWith(code)) return name;
  }
  // Samsung Galaxy A / M families: SM-A065F -> A06, SM-A325N -> A32,
  // SM-A155F -> A15, SM-M146B -> M14. The two digits after the series
  // letter are the model number; the third digit is a variant.
  const samsung = raw.match(/^SM-([AM])(\d{2})\d/i);
  if (samsung) return `Samsung Galaxy ${samsung[1].toUpperCase()}${samsung[2]}`;
  // Samsung already-friendly or other brands (Tecno/Infinix/Xiaomi often
  // report marketing names like "TECNO Spark 20") pass through as-is.
  return raw;
}

export function mapPlayer(p: Record<string, unknown>): DeviceRecord {
  // The GET /players LIST response does not include notification_types
  // (it is an opt-in extra field), so defaulting it to 0 marked every
  // device "never subscribed". The list payload does carry
  // invalid_identifier: false = subscribed, true = unsubscribed.
  // Use notification_types only when actually present (>0 = subscribed,
  // 0/-99 = never, negatives = opted out / errors).
  const invalid = isInvalidIdentifier(p.invalid_identifier);
  const hasNotificationTypes = p.notification_types !== undefined && p.notification_types !== null;
  const notificationTypes = Number(p.notification_types ?? 0);
  const subscribed = hasNotificationTypes
    ? notificationTypes > 0 && !invalid
    : !invalid && Boolean(p.identifier);
  const model = String(p.device_model || "Unknown device");
  return {
    id: String(p.id || ""),
    model,
    modelName: friendlyModelName(model),
    recordCount: 1,
    adId: p.ad_id ? String(p.ad_id) : null,
    pushToken: p.identifier ? String(p.identifier) : null,
    platform: DEVICE_TYPES[Number(p.device_type)] || `Type ${p.device_type}`,
    osVersion: p.device_os ? String(p.device_os) : null,
    appVersion: p.game_version ? String(p.game_version) : null,
    country: p.country ? String(p.country) : null,
    language: p.language ? String(p.language) : null,
    subscribed,
    invalid,
    sessionCount: Number(p.session_count || 0),
    lastActiveAt: unixToIso(p.last_active),
    createdAt: unixToIso(p.created_at),
    externalId: p.external_user_id ? String(p.external_user_id) : null,
    tags: (p.tags && typeof p.tags === "object" ? p.tags : {}) as Record<string, string>,
  };
}

export interface DevicesResult {
  configured: boolean;
  error: string | null;
  records: number; // raw OneSignal player records
  duplicatesMerged: number; // records folded into another row
  total: number; // unique phones after dedupe
  subscribed: number;
  neverSubscribed: number;
  devices: DeviceRecord[];
  byCountry: { country: string; devices: number }[];
  byModel: { model: string; devices: number }[];
  byPlatform: { platform: string; devices: number }[];
  byAppVersion: { version: string; devices: number }[];
}

function tally<T extends string>(devices: DeviceRecord[], pick: (d: DeviceRecord) => string | null, label: T) {
  const map = new Map<string, number>();
  for (const d of devices) {
    const k = pick(d) || "Unknown";
    map.set(k, (map.get(k) || 0) + 1);
  }
  return [...map.entries()]
    .map(([k, n]) => ({ [label]: k, devices: n }) as Record<T, string> & { devices: number })
    .sort((a, b) => b.devices - a.devices);
}


// ---------------- Dedupe: one row per phone ----------------
// OneSignal can hold several player records for one physical phone
// (reinstall, permission change, token rotation). Counting records would
// count the same person twice, so records are grouped into phones:
//  - Definite: same advertising ID, same external user ID, or same push
//    token — that is the same install/phone beyond doubt.
//  - Probable reinstall: same model + platform + OS + language + country,
//    the older record unsubscribed/invalid and quiet before the newer
//    record was created (old install died, new one replaced it) — and
//    only when that pairing is unambiguous. Two different people with
//    the same phone model are never merged on a guess.
// The most recent record wins the row; sessions add up.
export function dedupeDevices(records: DeviceRecord[]): DeviceRecord[] {
  const parent = records.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number) => { parent[find(a)] = find(b); };

  const byKey = new Map<string, number>();
  records.forEach((d, i) => {
    for (const key of [d.adId && `ad:${d.adId}`, d.externalId && `ext:${d.externalId}`,
                       d.pushToken && `tok:${d.pushToken}`]) {
      if (!key) continue;
      const seen = byKey.get(key);
      if (seen === undefined) byKey.set(key, i); else union(seen, i);
    }
  });

  const fingerprint = (d: DeviceRecord) =>
    [d.model, d.platform, d.osVersion || "", d.language || "", d.country || ""].join("|");
  // Probable reinstall edges, applied only when unambiguous: if an old
  // record could belong to two different newer phones with the same model,
  // merging would risk counting two people as one — so it stays separate.
  // Records already identified by a strong ID are spoken for — a probable
  // edge must never pull a different person into that phone.
  const strongGroupSize = new Map<number, number>();
  records.forEach((_, i) => strongGroupSize.set(find(i), (strongGroupSize.get(find(i)) || 0) + 1));
  const probable: [number, number][] = [];
  for (let i = 0; i < records.length; i++) {
    for (let j = i + 1; j < records.length; j++) {
      const a = records[i], b = records[j];
      if (find(i) === find(j)) continue;
      if ((strongGroupSize.get(find(i)) || 1) > 1 || (strongGroupSize.get(find(j)) || 1) > 1) continue;
      if (!a.model || a.model === "Unknown device" || fingerprint(a) !== fingerprint(b)) continue;
      if (!a.osVersion && !a.language && !a.country) continue;
      const [older, newer] = (a.lastActiveAt || "") <= (b.lastActiveAt || "") ? [a, b] : [b, a];
      const sequential = Boolean(older.lastActiveAt && newer.createdAt &&
        older.lastActiveAt < newer.createdAt);
      if (sequential && (older.invalid || !older.subscribed)) probable.push([i, j]);
    }
  }
  const partnerCount = new Map<number, number>();
  for (const [i, j] of probable) {
    partnerCount.set(find(i), (partnerCount.get(find(i)) || 0) + 1);
    partnerCount.set(find(j), (partnerCount.get(find(j)) || 0) + 1);
  }
  for (const [i, j] of probable) {
    if (partnerCount.get(find(i)) === 1 && partnerCount.get(find(j)) === 1) union(i, j);
  }

  const groups = new Map<number, DeviceRecord[]>();
  records.forEach((d, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) || []), d]);
  });
  const phones = [...groups.values()].map((group) => {
    const sorted = [...group].sort((x, y) =>
      (y.lastActiveAt || "").localeCompare(x.lastActiveAt || ""));
    const winner = { ...sorted[0] };
    winner.recordCount = group.length;
    winner.sessionCount = group.reduce((sum, d) => sum + d.sessionCount, 0);
    winner.createdAt = group.map((d) => d.createdAt).filter(Boolean).sort()[0] || winner.createdAt;
    return winner;
  });
  phones.sort((a, b) => (b.lastActiveAt || "").localeCompare(a.lastActiveAt || ""));
  return phones;
}

function publicDevice(d: DeviceRecord): DeviceRecord {
  // Never send advertising IDs or push tokens to the browser.
  return { ...d, adId: null, pushToken: null };
}

// Raw player records from OneSignal, or null when the list can't be
// fetched. Shared by the Devices view and exact push targeting.
export async function fetchAllPlayers(creds: OneSignalCreds): Promise<DeviceRecord[] | null> {
  if (!creds.restApiKey) return null;
  const devices: DeviceRecord[] = [];
  let offset = 0;
  for (let page = 0; page < 10; page++) {
    const res = await fetch(
      `https://onesignal.com/api/v1/players?app_id=${encodeURIComponent(creds.appId)}&limit=300&offset=${offset}`,
      { headers: { Authorization: `Basic ${creds.restApiKey}` } }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    const players = Array.isArray(data.players) ? (data.players as Record<string, unknown>[]) : [];
    devices.push(...players.map(mapPlayer));
    offset += players.length;
    if (players.length < 300) break;
  }
  return devices;
}

export async function listDevices(creds: OneSignalCreds): Promise<DevicesResult> {
  const empty: DevicesResult = {
    configured: false, error: null, records: 0, duplicatesMerged: 0,
    total: 0, subscribed: 0, neverSubscribed: 0,
    devices: [], byCountry: [], byModel: [], byPlatform: [], byAppVersion: [],
  };
  if (!creds.restApiKey) return { ...empty, error: NOT_CONFIGURED };
  try {
    const devices = await fetchAllPlayers(creds);
    if (!devices) {
      return { ...empty, configured: true, error: "OneSignal refused the device list. Check the REST API key in Settings." };
    }
    const phones = dedupeDevices(devices);
    const subscribed = phones.filter((d) => d.subscribed).length;
    return {
      configured: true, error: null,
      records: devices.length,
      duplicatesMerged: devices.length - phones.length,
      total: phones.length, subscribed,
      neverSubscribed: phones.length - subscribed,
      devices: phones.map(publicDevice),
      byCountry: tally(phones, (d) => d.country, "country"),
      byModel: tally(phones, (d) => d.modelName, "model"),
      byPlatform: tally(phones, (d) => d.platform, "platform"),
      byAppVersion: tally(phones, (d) => d.appVersion, "version"),
    };
  } catch (err) {
    return { ...empty, configured: true, error: `Could not reach OneSignal: ${(err as Error).message}` };
  }
}
