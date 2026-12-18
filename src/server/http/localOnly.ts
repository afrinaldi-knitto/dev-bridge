import type { NextFunction, Request, RequestHandler, Response } from "express";
import { tokenMatches } from "../auth/bearer.js";

/**
 * Host lokal PERSIS (hostname setelah port dibuang harus sama persis).
 * startsWith ditolak: "localhost.evil.com" / "127.0.0.1.nip.io" BUKAN lokal.
 */
export function isLocalHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  let hostname = h;
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    hostname = end >= 0 ? h.slice(0, end + 1) : h;
  } else {
    hostname = h.split(":")[0]!;
  }
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

/**
 * Pelindung rute lokal (semua kecuali /mcp):
 * - Tolak request yang datang lewat tunnel (header CF-*) -> 404, UI tidak terekspos internet.
 * - Wajib Host 127.0.0.1/localhost (anti DNS-rebinding).
 * - Bila Origin ada, harus origin lokal yang sama (anti CSRF dari web lain).
 * - Launch key: ?k=<key> ditukar menjadi cookie HttpOnly SameSite=Strict.
 */
export function localOnly(opts: { port: number; launchKey?: string }): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith("/mcp")) return next();
    // Request via Cloudflare Tunnel selalu membawa CF-*; jangan pernah layani UI/API darinya.
    if (req.get("cf-connecting-ip") || req.get("cf-ray")) return res.status(404).json({ error: "not_found" });
    if (!isLocalHostHeader(req.get("host"))) return res.status(404).json({ error: "not_found" });
    const origin = req.get("origin");
    if (origin) {
      try {
        const o = new URL(origin);
        if (!(o.hostname === "127.0.0.1" || o.hostname === "localhost" || o.hostname === "::1")) return res.status(403).json({ error: "forbidden_origin" });
      } catch {
        return res.status(403).json({ error: "forbidden_origin" });
      }
    }
    if (opts.launchKey) {
      const qk = typeof req.query.k === "string" ? req.query.k : null;
      if (qk && tokenMatches(qk, opts.launchKey)) {
        res.cookie("devbridge_session", opts.launchKey, { httpOnly: true, sameSite: "strict", path: "/" });
        // Pertahankan parameter lain (mis. ?connect=1) saat kunci ditukar jadi cookie.
        const rest = new URLSearchParams();
        for (const [key, val] of Object.entries(req.query)) if (key !== "k" && typeof val === "string") rest.set(key, val);
        const qs = rest.toString();
        return res.redirect(req.path + (qs ? `?${qs}` : ""));
      }
      const cookie = parseCookies(req.get("cookie") ?? "").devbridge_session;
      const headerKey = req.get("x-devbridge-key") ?? "";
      if ((cookie && tokenMatches(cookie, opts.launchKey)) || (headerKey && tokenMatches(headerKey, opts.launchKey))) return next();
      if (req.path.startsWith("/api")) return res.status(401).json({ error: "unauthorized_local", hint: "Buka UI dari URL berisi ?k=… yang dicetak CLI." });
      // Halaman shell boleh dimuat; API tetap terkunci sampai cookie terpasang.
      return next();
    }
    next();
  };
}

export function parseCookies(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of s.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
