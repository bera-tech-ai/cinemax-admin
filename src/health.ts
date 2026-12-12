"use strict";
import { config } from "./config";

// Live probes of the real Cinemax surfaces. Every check is a real HTTP call
// with a timeout; failures are reported as failures, never smoothed over.

export interface ProbeResult {
  name: string;
  url: string;
  ok: boolean;
  status: number | null;
  ms: number | null;
  detail: string;
}

async function probe(
  name: string,
  url: string,
  expectJsonKey?: string,
  reachableCountsAsUp = false
): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const ms = Date.now() - started;
    let detail = `HTTP ${res.status}`;
    // Some hosts (the sports stream host) have no root page and 404 there
    // while streams work fine. For those, any non-5xx answer = host is up.
    let ok = reachableCountsAsUp ? res.status < 500 : res.ok;
    if (reachableCountsAsUp && !res.ok && ok) detail += " · host reachable (no root page, normal for this host)";
    if (expectJsonKey && res.ok) {
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (data && expectJsonKey in data) {
        detail += ` · ${expectJsonKey}=${String(data[expectJsonKey]).slice(0, 60)}`;
      } else {
        ok = false;
        detail += ` · missing ${expectJsonKey} in response`;
      }
    }
    return { name, url, ok, status: res.status, ms, detail };
  } catch (err) {
    return {
      name, url, ok: false, status: null, ms: Date.now() - started,
      detail: `Unreachable: ${(err as Error).message}`,
    };
  }
}

export interface UpdateManifest {
  version?: string;
  title?: string;
  url?: string;
  notes?: string[];
  sportsStreamHost?: string;
  [key: string]: unknown;
}

export async function fetchManifest(): Promise<{ ok: boolean; manifest: UpdateManifest | null; error: string | null }> {
  try {
    const res = await fetch(config.updateManifestUrl, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { ok: false, manifest: null, error: `HTTP ${res.status}` };
    const manifest = (await res.json()) as UpdateManifest;
    return { ok: true, manifest, error: null };
  } catch (err) {
    return { ok: false, manifest: null, error: (err as Error).message };
  }
}

export async function runHealthChecks(): Promise<ProbeResult[]> {
  const manifest = await fetchManifest();
  const checks: Promise<ProbeResult>[] = [
    probe("Cinemax API (plans endpoint)", `${config.cinemaxApiUrl}/api/plans`, "success"),
    probe("Cinemax API (home page)", `${config.cinemaxApiUrl}/`),
    probe("App update manifest", config.updateManifestUrl, "version"),
  ];
  const sportsHost = manifest.manifest?.sportsStreamHost;
  if (typeof sportsHost === "string" && sportsHost.startsWith("http")) {
    checks.push(probe("Sports stream host", sportsHost, undefined, true));
  }
  return Promise.all(checks);
}
