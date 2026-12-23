"use strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Minimal .env loader (no dependency): only fills vars that are not set.
(function loadEnv(): void {
  const path = join(__dirname, "..", ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
})();

export const config = {
  port: Number(process.env.PORT || 3100),
  databaseUrl: process.env.DATABASE_URL || "",
  // Admin login. Bera sets these himself (Vercel env / .env). Never in chat, never in git.
  adminEmail: (process.env.ADMIN_EMAIL || "").trim().toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || "",
  sessionSecret: process.env.SESSION_SECRET || "",
  // OneSignal (Cinemax app). App ID is public; the REST API key is Bera's to add.
  onesignalAppId: process.env.ONESIGNAL_APP_ID || "70d22a9c-d86f-4f94-9f64-00ab40c5916d",
  onesignalRestApiKey: process.env.ONESIGNAL_REST_API_KEY || "",
  // Real, already-live Cinemax surfaces the dashboard reads.
  cinemaxApiUrl: (process.env.CINEMAX_API_URL || "https://moviebox-pi-six.vercel.app").replace(/\/$/, ""),
  updateManifestUrl:
    process.env.UPDATE_MANIFEST_URL ||
    "https://raw.githubusercontent.com/bera-tech-ai/cinemax-trial/main/cinemax-update.json",
  // PayHero (M-Pesa) for app premium payments. Optional until accounts launch.
  payheroUsername: process.env.PAYHERO_USERNAME || "",
  payheroPassword: process.env.PAYHERO_PASSWORD || "",
  payheroChannelId: process.env.PAYHERO_CHANNEL_ID || "",
  publicUrl: (process.env.PUBLIC_URL || "").replace(/\/$/, ""),
  // Bera API unlimited key (Movies+Sports+TV). Dashboard Settings value wins;
  // env is fallback. Internal secret guards the app-server key endpoint.
  beraApiKey: process.env.BERA_API_KEY || "",
  internalSecret: process.env.CINEMAX_INTERNAL_SECRET || "",
};

export const hasDatabase = Boolean(config.databaseUrl);
export const hasAdminLogin = Boolean(config.adminEmail && config.adminPassword);
export const hasOneSignalKey = Boolean(config.onesignalRestApiKey);
export const hasPayHero = Boolean(
  config.payheroUsername && config.payheroPassword && config.payheroChannelId
);
