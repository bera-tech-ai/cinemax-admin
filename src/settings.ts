"use strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { config } from "./config";
import { Store } from "./store";

// Runtime settings Bera can edit in the dashboard instead of Vercel env.
// Admin email/password deliberately stay in env (they are the login itself).
// Secret values are AES-256-GCM encrypted at rest with a key derived from
// SESSION_SECRET (falling back to a value derived from the admin password,
// same pattern as session signing). The browser only ever sees masked state.

export interface SettingDef {
  key: string;
  label: string;
  secret: boolean;
  help: string;
  envValue: () => string;
}

export const SETTING_DEFS: SettingDef[] = [
  { key: "ONESIGNAL_REST_API_KEY", label: "OneSignal REST API key", secret: true,
    help: "OneSignal dashboard → Cinemax → Settings → Keys & IDs. Switches on subscriber counts, the Devices list and push sending.",
    envValue: () => config.onesignalRestApiKey },
  { key: "ONESIGNAL_APP_ID", label: "OneSignal App ID", secret: false,
    help: "Public app identifier for the Cinemax OneSignal app.",
    envValue: () => config.onesignalAppId },
  { key: "PAYHERO_USERNAME", label: "PayHero username", secret: false,
    help: "For M-Pesa premium payments in the app.",
    envValue: () => config.payheroUsername },
  { key: "PAYHERO_PASSWORD", label: "PayHero password", secret: true,
    help: "PayHero API password for M-Pesa STK pushes.",
    envValue: () => config.payheroPassword },
  { key: "PAYHERO_CHANNEL_ID", label: "PayHero channel ID", secret: false,
    help: "PayHero payment channel used for premium.",
    envValue: () => config.payheroChannelId },
  { key: "CINEMAX_API_URL", label: "Cinemax API URL", secret: false,
    help: "Base URL of the sellable Cinemax API (health checks + customer page).",
    envValue: () => config.cinemaxApiUrl },
  { key: "UPDATE_MANIFEST_URL", label: "Update manifest URL", secret: false,
    help: "cinemax-update.json the app reads for the update popup.",
    envValue: () => config.updateManifestUrl },
  { key: "PUBLIC_URL", label: "Public URL of this dashboard", secret: false,
    help: "Used for payment callback URLs, e.g. https://cinemax-admin-gamma.vercel.app",
    envValue: () => config.publicUrl },
  { key: "WEBHOOK_URL", label: "Webhook URL", secret: true,
    help: "Optional. Admin events (new subscriber, payment, support ticket) are POSTed here as JSON.",
    envValue: () => process.env.WEBHOOK_URL || "" },
  { key: "BERA_API_KEY", label: "Bera API key (TV + Football)", secret: true,
    help: "Unlimited Bera API key used server-side by the Cinemax app for TV channels and Football. Change it here anytime; the app server picks it up within a minute, no rebuild.",
    envValue: () => config.beraApiKey },
  { key: "SUPPORT_EMAIL", label: "Support email shown in app", secret: false,
    help: "Published to the app via /api/app/config for the help screen.",
    envValue: () => process.env.SUPPORT_EMAIL || "" },
];

const CONFIG_KEY = "runtime_settings";

interface StoredEntry {
  cipher: string; // iv:tag:data, base64url
  last4: string;
  updatedAt: string;
  updatedBy: string;
}

function encryptionKey(): Buffer {
  const material = config.sessionSecret || `cinemax-admin:${config.adminPassword}`;
  return createHash("sha256").update(`cinemax-admin-settings:${material}`).digest();
}

export function encryptSetting(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, data].map((b) => b.toString("base64url")).join(":");
}

export function decryptSetting(stored: string): string | null {
  try {
    const [iv, tag, data] = stored.split(":").map((p) => Buffer.from(p, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null; // SESSION_SECRET changed since saving — treat as unset
  }
}

async function loadEntries(store: Store): Promise<Record<string, StoredEntry>> {
  const saved = await store.getConfig(CONFIG_KEY).catch(() => null);
  const entries = (saved?.entries || {}) as Record<string, StoredEntry>;
  return entries && typeof entries === "object" ? entries : {};
}

/** Effective value: dashboard-saved wins, env var is the fallback. */
export async function getSetting(store: Store, key: string): Promise<string> {
  const def = SETTING_DEFS.find((d) => d.key === key);
  const entries = await loadEntries(store);
  const entry = entries[key];
  if (entry?.cipher) {
    const value = decryptSetting(entry.cipher);
    if (value) return value;
  }
  return def ? def.envValue() : "";
}

export async function getSettings(store: Store, keys: string[]): Promise<Record<string, string>> {
  const entries = await loadEntries(store);
  const out: Record<string, string> = {};
  for (const key of keys) {
    const def = SETTING_DEFS.find((d) => d.key === key);
    const entry = entries[key];
    const saved = entry?.cipher ? decryptSetting(entry.cipher) : null;
    out[key] = saved || (def ? def.envValue() : "");
  }
  return out;
}

export interface SettingState {
  key: string;
  label: string;
  secret: boolean;
  help: string;
  set: boolean;
  source: "dashboard" | "env" | "none";
  masked: string; // e.g. "••••ab12" — never the full value
  value: string | null; // only for non-secret settings
  updatedAt: string | null;
  updatedBy: string | null;
}

export async function listSettingStates(store: Store): Promise<SettingState[]> {
  const entries = await loadEntries(store);
  return SETTING_DEFS.map((def) => {
    const entry = entries[def.key];
    const saved = entry?.cipher ? decryptSetting(entry.cipher) : null;
    const env = def.envValue();
    const effective = saved || env;
    return {
      key: def.key,
      label: def.label,
      secret: def.secret,
      help: def.help,
      set: Boolean(effective),
      source: saved ? "dashboard" : env ? "env" : "none",
      masked: effective ? `••••${effective.slice(-4)}` : "",
      value: def.secret ? null : effective || null,
      updatedAt: entry?.updatedAt || null,
      updatedBy: entry?.updatedBy || null,
    };
  });
}

export async function saveSetting(
  store: Store, key: string, value: string, actor: string
): Promise<SettingState> {
  const def = SETTING_DEFS.find((d) => d.key === key);
  if (!def) throw new Error("unknown_setting");
  const entries = await loadEntries(store);
  if (!value) {
    delete entries[key]; // clearing reverts to the env fallback
  } else {
    entries[key] = {
      cipher: encryptSetting(value),
      last4: value.slice(-4),
      updatedAt: new Date().toISOString(),
      updatedBy: actor,
    };
  }
  await store.setConfig(CONFIG_KEY, { entries }, actor);
  await store.audit(actor, "setting_change", `${key} ${value ? "saved (masked ••••" + value.slice(-4) + ")" : "cleared"}`);
  const states = await listSettingStates(store);
  return states.find((s) => s.key === key)!;
}
