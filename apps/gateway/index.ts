/**
 * Plannotator session gateway: one port, many sessions.
 *
 * Instead of every review/annotate session binding its own port and publishing
 * its own tailscale mapping, sessions stay on loopback and register themselves
 * in ~/.plannotator/sessions/<pid>.json (which plannotator already writes).
 * This gateway reads that registry and proxies
 *
 *   http://<gateway>:<port>/s/<reviewId>/...   ->   http://127.0.0.1:<session-port>/...
 *
 * so a single port (and a single tailscale serve mapping) can front every
 * live session. The inbox already runs this way; the gateway extends it to
 * review/annotate sessions without touching their per-process servers.
 *
 * Usage:
 *   PLANNOTATOR_GATEWAY_PORT=19432 bun apps/gateway/index.ts
 *
 * Then expose only this port (e.g. via `tailscale serve`) and open
 *   https://<host>:<port>/s/<pn-xxxxxx>/
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const PORT = Number(process.env.PLANNOTATOR_GATEWAY_PORT ?? 19432);
const SESSIONS_DIR = join(homedir(), ".plannotator", "sessions");

interface SessionRecord {
  pid: number;
  port: number;
  url: string;
  mode: string;
  project?: string;
  reviewId?: string;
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
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

// Publish over the tailnet if tailscale is available, so the phone can reach
// the single port without a separate setup step. Best-effort: a missing or
// stopped tailscale just leaves the gateway loopback-only.
try {
  const { spawnSync } = await import("node:child_process");
  const tailscaleBin = ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"].find((p) => { try { require("node:fs").accessSync(p); return true; } catch { return false; } }) ?? "tailscale";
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

    if (path === "/" || path === "/index.html") {
      const sessions = readSessions().filter(isAlive);
      const host = (req.headers.get("host") ?? "").split(":")[0] || "127.0.0.1";
      const links = sessions
        .map((s) => {
          // Sessions published over tailscale serve on the same port number
          // over HTTPS; fall back to the gateway-proxied path otherwise.
          const href = s.url && /^https?:/.test(s.url) && !s.url.includes("localhost")
            ? s.url
            : (host !== "127.0.0.1" ? `https://${host}:${s.port}/` : `/s/${s.reviewId ?? s.pid}/`);
          return `<li><a href="${href}">${s.reviewId ?? s.pid}</a> — ${s.mode} · ${s.project ?? ""} · ${s.target ?? ""}</li>`;
        })
        .join("");
      const html = `<!doctype html><html><head><title>Plannotator gateway</title></head><body><h1>Plannotator gateway</h1><p>One port, many sessions.</p><ul>${links}</ul></body></html>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    // Direct, path-prefixed access: /s/<id>/...
    let match = path.match(/^\/s\/([^/]+)(\/.*)?$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const rest = match[2] ?? "/";
      const rec = findSession(id);
      if (!rec || !isAlive(rec)) {
        return new Response("session not found or no longer running", { status: 404 });
      }
      try {
        return await proxy(req, rec.port, rest);
      } catch (err) {
        return new Response(`upstream error: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
      }
    }

    // The UI uses absolute paths (/api/..., /assets/...). Route those based on
    // the Referer, which carries the /s/<id>/ prefix of the page that made
    // the request, so a single port can still front many sessions.
    const referer = req.headers.get("referer");
    const refMatch = referer?.match(/\/s\/([^/]+)\//);
    if (refMatch) {
      const rec = findSession(decodeURIComponent(refMatch[1]));
      if (rec && isAlive(rec)) {
        try {
          return await proxy(req, rec.port, path);
        } catch (err) {
          return new Response(`upstream error: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
        }
      }
    }

    return new Response("not found", { status: 404 });
  },
});

console.error(`[plannotator-gateway] listening on http://127.0.0.1:${server.port}`);
console.error(`[plannotator-gateway] sessions dir: ${SESSIONS_DIR}`);
console.error(`[plannotator-gateway] open http://127.0.0.1:${server.port}/ for the index`);
