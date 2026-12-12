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

export async function sendPush(creds: OneSignalCreds, opts: {
  title: string;
  body: string;
  audience: string; // all | premium | user
  targetUserId: string | null;
  deepLink: string | null;
}): Promise<SendResult> {
  if (!creds.restApiKey) {
    return { ok: false, onesignalId: null, notConfigured: true, error: NOT_CONFIGURED };
  }

  const payload: Record<string, unknown> = {
    app_id: creds.appId,
    headings: { en: opts.title },
    contents: { en: opts.body },
  };
  if (opts.deepLink) payload.url = opts.deepLink;

  if (opts.audience === "user" && opts.targetUserId) {
    // App must call OneSignal.login(userId) for this to reach one person.
    payload.include_aliases = { external_id: [opts.targetUserId] };
    payload.target_channel = "push";
  } else if (opts.audience === "premium") {
    // App must tag premium users with plan=premium in OneSignal.
    payload.filters = [{ field: "tag", key: "plan", relation: "=", value: "premium" }];
  } else {
    payload.included_segments = ["Subscribed Users"];
  }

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
  model: string;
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
  return {
    id: String(p.id || ""),
    model: String(p.device_model || "Unknown device"),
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
  total: number;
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

export async function listDevices(creds: OneSignalCreds): Promise<DevicesResult> {
  const empty: DevicesResult = {
    configured: false, error: null, total: 0, subscribed: 0, neverSubscribed: 0,
    devices: [], byCountry: [], byModel: [], byPlatform: [], byAppVersion: [],
  };
  if (!creds.restApiKey) return { ...empty, error: NOT_CONFIGURED };
  try {
    const devices: DeviceRecord[] = [];
    let offset = 0;
    for (let page = 0; page < 10; page++) {
      const res = await fetch(
        `https://onesignal.com/api/v1/players?app_id=${encodeURIComponent(creds.appId)}&limit=300&offset=${offset}`,
        { headers: { Authorization: `Basic ${creds.restApiKey}` } }
      );
      if (!res.ok) {
        return { ...empty, configured: true, error: `OneSignal refused the device list (HTTP ${res.status}). Check the REST API key in Settings.` };
      }
      const data = (await res.json()) as Record<string, unknown>;
      const players = Array.isArray(data.players) ? (data.players as Record<string, unknown>[]) : [];
      devices.push(...players.map(mapPlayer));
      offset += players.length;
      if (players.length < 300) break;
    }
    devices.sort((a, b) => (b.lastActiveAt || "").localeCompare(a.lastActiveAt || ""));
    const subscribed = devices.filter((d) => d.subscribed).length;
    return {
      configured: true, error: null, total: devices.length, subscribed,
      neverSubscribed: devices.length - subscribed, devices,
      byCountry: tally(devices, (d) => d.country, "country"),
      byModel: tally(devices, (d) => d.model, "model"),
      byPlatform: tally(devices, (d) => d.platform, "platform"),
      byAppVersion: tally(devices, (d) => d.appVersion, "version"),
    };
  } catch (err) {
    return { ...empty, configured: true, error: `Could not reach OneSignal: ${(err as Error).message}` };
  }
}
