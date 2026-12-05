/**
 * Plannotator session gateway: one port, many sessions.
 *
 * Sessions stay on loopback and register in ~/.plannotator/sessions/<pid>.json.
 * This gateway fronts them all on a single port so there is one external
 * (tailnet) surface instead of one port per session:
 *
 *   /s/<id>/...  ->  session (sets a cookie, then serves at /)
 *   /, /api/..., /assets/...  ->  the session named by the cookie or Referer
 *
 * The cookie lets the SPA render at its expected root path (/) while every
 * request is still routed to the right session, so a single port serves many
 * sessions without the SPA needing a base path.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const PORT = Number(process.env.PLANNOTATOR_GATEWAY_PORT ?? 19432);
const SESSIONS_DIR = join(homedir(), ".plannotator", "sessions");
const COOKIE = "pn_session";

interface SessionRecord {
  pid: number;
  port: number;
  url: string;
  mode: string;
  project?: string;
  reviewId?: string;
  target?: string;
}

function readSessions(): SessionRecord[] {
  const out: SessionRecord[] = [];
  let entries: string[];
  try {
    entries = readdirSync(SESSIONS_DIR);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = readFileSync(join(SESSIONS_DIR, name), "utf8");
      const rec = JSON.parse(raw) as SessionRecord;
      if (typeof rec.port === "number" && rec.port > 0) out.push(rec);
    } catch {
      // ignore stale/corrupt entries
    }
  }
  return out;
}

function findSession(id: string): SessionRecord | undefined {
  return readSessions().find((s) => s.reviewId === id || String(s.pid) === id);
}

function isAlive(rec: SessionRecord): boolean {
  try {
    process.kill(rec.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cookieValue(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function resolveSession(req: Request, path: string): SessionRecord | undefined {
  // 1. explicit path prefix
  const m = path.match(/^\/s\/([^/]+)/);
  if (m) {
    const rec = findSession(decodeURIComponent(m[1]));
    if (rec && isAlive(rec)) return rec;
  }
  // 2. cookie
  const c = cookieValue(req, COOKIE);
  if (c) {
    const rec = findSession(c);
    if (rec && isAlive(rec)) return rec;
  }
  // 3. referer
  const ref = req.headers.get("referer");
  const rm = ref?.match(/\/s\/([^/]+)/);
  if (rm) {
    const rec = findSession(decodeURIComponent(rm[1]));
    if (rec && isAlive(rec)) return rec;
  }
  return undefined;
}

async function proxy(req: Request, targetPort: number, pathname: string): Promise<Response> {
  const url = new URL(req.url);
  const upstream = `http://127.0.0.1:${targetPort}${pathname}${url.search}`;
  const headers = new Headers(req.headers);
  headers.set("host", `127.0.0.1:${targetPort}`);
  const init: RequestInit = { method: req.method, headers, redirect: "manual" };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = req.body;
    // @ts-expect-error duplex needed for streaming bodies
    init.duplex = "half";
  }
  const res = await fetch(upstream, init);
  const body = await res.arrayBuffer();
  const outHeaders = new Headers(res.headers);
  return new Response(body, { status: res.status, statusText: res.statusText, headers: outHeaders });
}

// Publish over the tailnet if tailscale is available.
try {
  const { spawnSync } = await import("node:child_process");
  const { accessSync } = await import("node:fs");
  const tailscaleBin = ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"].find((p) => { try { accessSync(p); return true; } catch { return false; } }) ?? "tailscale";
  const r = spawnSync(tailscaleBin, ["serve", "--bg", String(PORT)], { stdio: "ignore" });
  if (r.status === 0) console.error(`[plannotator-gateway] published over tailnet (tailscale serve)`);
} catch {
  // tailscale not on PATH; loopback-only
}

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    // Index page
    if (path === "/" || path === "/index.html") {
      // If a session cookie is set, proxy the root to that session (SPA at /)
      const rec = resolveSession(req, path);
      if (rec) {
        try {
          return await proxy(req, rec.port, "/");
        } catch (err) {
          return new Response(`upstream error: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
        }
      }
      const sessions = readSessions().filter(isAlive);
      const host = (req.headers.get("host") ?? "").split(":")[0] || "127.0.0.1";
      const links = sessions
        .map((s) => {
          const id = s.reviewId ?? String(s.pid);
          return `<li><a href="/s/${id}/">${id}</a> — ${s.mode} · ${s.project ?? ""} · ${s.target ?? ""}</li>`;
        })
        .join("");
      const html = `<!doctype html><html><head><title>Plannotator gateway</title></head><body><h1>Plannotator gateway</h1><p>One port, many sessions.</p><ul>${links}</ul></body></html>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    // Select a session: set cookie and redirect to /
    const sel = path.match(/^\/s\/([^/]+)\/?$/);
    if (sel) {
      const id = decodeURIComponent(sel[1]);
      const rec = findSession(id);
      if (!rec || !isAlive(rec)) {
        return new Response("session not found or no longer running", { status: 404 });
      }
      const headers = new Headers({ location: "/" });
      headers.append("set-cookie", `${COOKIE}=${encodeURIComponent(id)}; Path=/; SameSite=Lax`);
      return new Response(null, { status: 302, headers });
    }

    // Everything else: proxy to the resolved session
    const rec = resolveSession(req, path);
    if (rec) {
      try {
        return await proxy(req, rec.port, path);
      } catch (err) {
        return new Response(`upstream error: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
      }
    }

    return new Response("not found", { status: 404 });
  },
});

console.error(`[plannotator-gateway] listening on http://127.0.0.1:${server.port}`);
console.error(`[plannotator-gateway] sessions dir: ${SESSIONS_DIR}`);
console.error(`[plannotator-gateway] open http://127.0.0.1:${server.port}/ for the index`);
