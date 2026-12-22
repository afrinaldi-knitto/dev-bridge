import type { Express, NextFunction, Request, Response } from "express";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { tokenMatches } from "../auth/bearer.js";
import type { Ctx } from "../context.js";
import { originOf } from "../http/oauthRoutes.js";
import { buildServer } from "./buildServer.js";

/**
 * Auth /mcp: terima token statis DevBridge (Claude, header Bearer) ATAU OAuth
 * access token (Gemini). Tanpa auth yang sah dan OAuth aktif, balas 401 dengan
 * WWW-Authenticate RFC 9728 agar klien cloud bisa discovery otomatis.
 */
function mcpAuth(ctx: Ctx) {
  return (req: Request, res: Response, next: NextFunction) => {
    const h = req.get("authorization") ?? "";
    const given = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    if (given && tokenMatches(given, ctx.token)) {
      res.locals.devbridgeAgent = { id: "static:shared", label: "Shared static bearer" };
      return next();
    }
    if (given) {
      const identity = ctx.oauth.agentIdentityForAccessToken(given);
      if (identity) {
        res.locals.devbridgeAgent = identity;
        return next();
      }
    }
    if (ctx.oauth.enabled) {
      res.set("WWW-Authenticate", `Bearer resource_metadata="${originOf(req)}/.well-known/oauth-protected-resource", scope="mcp"`);
    }
    res.status(401).json({ error: "unauthorized", hint: "Kirim Authorization: Bearer <token statis DevBridge>, atau selesaikan OAuth (discovery RFC 9728), atau gunakan secret-path /mcp/<token>." });
  };
}

function rateLimit(maxPerMin = 300) {
  const hits = new Map<string, number[]>();
  let lastPrune = 0;
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.get("cf-connecting-ip") ?? req.ip ?? "unknown";
    const now = Date.now();
    const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
    arr.push(now);
    hits.set(ip, arr);
    // Pangkas entri IP usang agar map tidak tumbuh tanpa batas.
    if (now - lastPrune > 60_000) {
      lastPrune = now;
      for (const [k, v] of hits) {
        const live = v.filter((t) => now - t < 60_000);
        if (live.length) hits.set(k, live);
        else hits.delete(k);
      }
    }
    if (arr.length > maxPerMin) return res.status(429).json({ error: "rate_limited", hint: "Terlalu banyak request; tunggu sebentar." });
    next();
  };
}

/**
 * Mount POST /mcp sebagai Streamable HTTP stateless + JSON response,
 * sehingga aman di balik Cloudflare Tunnel (hindari SSE yang tertahan proxy).
 * Token boleh via header Bearer ATAU secret-path /mcp/<token> (fallback bila
 * custom connector Claude menolak header Authorization).
 */
export function mountMcp(app: Express, ctx: Ctx) {
  const handler = async (req: Request, res: Response) => {
    const identity = res.locals.devbridgeAgent as { id: string; label: string } | undefined;
    await ctx.agents.withAgent(identity ?? { id: "static:shared", label: "Shared static bearer" }, async () => {
      const server = buildServer(ctx);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
        enableJsonResponse: true, // hindari SSE lewat tunnel
      });
      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
  };
  // 16mb: menampung write_binary_file satu panggilan (base64 ±33% lebih besar dari binernya)
  // dan chunk upload biner; upload besar tetap lewat jalur chunked yang berurutan.
  const json = express.json({ limit: "16mb" });
  // Rate limit SEBELUM auth agar percobaan token/tebakan juga terbatasi.
  app.post("/mcp", rateLimit(), mcpAuth(ctx), json, handler);
  // Fallback secret-path: /mcp/<token>
  app.post("/mcp/:secret", rateLimit(), (req, res, next) => {
    if (ctx.config.allowSecretPath === false) return res.status(404).json({ error: "not_found", hint: "Secret-path dimatikan (allowSecretPath=false). Gunakan header Authorization Bearer atau OAuth." });
    if (req.params.secret && tokenMatches(req.params.secret, ctx.token)) { res.locals.devbridgeAgent = { id: "static:shared", label: "Shared static bearer" }; return next(); }
    return res.status(401).json({ error: "unauthorized" });
  }, json, handler);
  // GET probe (validator connector/browser): balas 200 info server agar validasi
  // "server bisa dijangkau" tidak salah vonis mati. Klien SSE sungguhan
  // (Accept: text/event-stream) tetap dapat 405 sesuai spesifikasi Streamable HTTP
  // untuk server yang tidak menawarkan stream GET.
  const getProbe = (req: Request, res: Response) => {
    const accept = req.get("accept") ?? "";
    if (accept.includes("text/event-stream")) {
      return res.status(405).json({ error: "method not allowed", hint: "Transport stateless: gunakan POST JSON-RPC; stream GET/SSE tidak ditawarkan server ini." });
    }
    return res.json({ name: "devbridge", version: "0.1.0", transport: "stateless", endpoint: "POST /mcp (JSON-RPC)", auth: "Bearer token statis, OAuth (discovery RFC 9728), atau secret-path /mcp/<token>" });
  };
  app.get("/mcp", getProbe);
  app.get("/mcp/:secret", getProbe);
  const notAllowed = (_req: Request, res: Response) => res.status(405).json({ error: "method not allowed", hint: "Gunakan POST dengan JSON-RPC (stateless)." });
  app.delete("/mcp", notAllowed);
  app.delete("/mcp/:secret", notAllowed);
}