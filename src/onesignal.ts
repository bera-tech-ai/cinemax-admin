"use strict";
import { config, hasOneSignalKey } from "./config";

// OneSignal push sending. Wired and ready, but it only actually sends when
// Bera has set ONESIGNAL_REST_API_KEY himself. Without the key every send
// attempt returns an honest "not configured" error — nothing is faked.
export interface SendResult {
  ok: boolean;
  onesignalId: string | null;
  error: string | null;
  notConfigured?: boolean;
}

export async function sendPush(opts: {
  title: string;
  body: string;
  audience: string; // all | premium | user
  targetUserId: string | null;
  deepLink: string | null;
}): Promise<SendResult> {
  if (!hasOneSignalKey) {
    return {
      ok: false,
      onesignalId: null,
      notConfigured: true,
      error:
        "ONESIGNAL_REST_API_KEY is not set. Add it in Vercel env (OneSignal dashboard → Settings → Keys & IDs) and this send will go out for real.",
    };
  }

  const payload: Record<string, unknown> = {
    app_id: config.onesignalAppId,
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
        Authorization: `Basic ${config.onesignalRestApiKey}`,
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
export async function subscriberStats(): Promise<
  { configured: false } | { configured: true; players: number; messageablePlayers: number }
> {
  if (!hasOneSignalKey) return { configured: false };
  try {
    const res = await fetch(`https://onesignal.com/api/v1/apps/${config.onesignalAppId}`, {
      headers: { Authorization: `Basic ${config.onesignalRestApiKey}` },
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
