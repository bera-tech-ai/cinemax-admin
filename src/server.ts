"use strict";
import express from "express";
import { join } from "node:path";
import { hashPassword } from "./auth";
import { config, hasAdminLogin, hasDatabase } from "./config";
import { MemoryStore } from "./memory-store";
import { PgStore } from "./pg-store";
import { buildRouter } from "./routes";
import { Store } from "./store";

export const store: Store = hasDatabase ? new PgStore() : new MemoryStore();

let ready: Promise<void> | null = null;

export function ensureReady(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await store.init();
      // Seed / refresh the owner admin from env. Bera sets ADMIN_EMAIL and
      // ADMIN_PASSWORD himself; changing the env password changes the login.
      if (hasAdminLogin) {
        await store.upsertAdmin(config.adminEmail, hashPassword(config.adminPassword), "owner");
      }
    })();
  }
  return ready;
}

export const app = express();
app.use(express.json({ limit: "256kb" }));
app.use(async (_req, _res, next) => {
  try {
    await ensureReady();
    next();
  } catch (err) {
    next(err);
  }
});
app.use("/api", buildRouter(store));
app.use(
  express.static(join(__dirname, "..", "public"), {
    setHeaders: (res, path) => {
      // The SPA shell must never be served stale after a deploy — a cached
      // app.js once made fixed buttons look still-broken on the phone.
      if (/\.(html|js|css)$/.test(path)) res.setHeader("Cache-Control", "no-cache");
    },
  })
);
app.get("*", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(join(__dirname, "..", "public", "index.html"));
});

if (require.main === module) {
  ensureReady()
    .then(() => {
      app.listen(config.port, "0.0.0.0", () => {
        console.log(
          `Cinemax Admin on http://localhost:${config.port} ` +
            `(store: ${store.kind}, admin login: ${hasAdminLogin ? "configured" : "NOT configured — set ADMIN_EMAIL/ADMIN_PASSWORD"})`
        );
      });
    })
    .catch((err) => {
      console.error("Failed to start:", err);
      process.exit(1);
    });
}
