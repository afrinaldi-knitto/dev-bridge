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
    if (given && (tokenMatches(given, ctx.token) || ctx.oauth.isAccessTokenValid(given))) return next();
    if (ctx.oauth.enabled) {
      res.set("WWW-Authenticate", `Bearer resource_metadata="${originOf(req)}/.well-known/oauth-protected-resource", scope="mcp"`);
    }
    res.status(401).json({ error: "unauthorized", hint: "Kirim Authorization: Bearer <token statis DevBridge>, atau selesaikan OAuth (discovery RFC 9728), atau gunakan secret-path /mcp/<token>." });
  };
}

function rateLimit(maxPerMin = 300) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip ?? "unknown";
    const now = Date.now();
    const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
    arr.push(now);
    hits.set(ip, arr);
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
  };
  // 16mb: menampung write_binary_file satu panggilan (base64 ±33% lebih besar dari binernya)
  // dan chunk upload biner; upload besar tetap lewat jalur chunked yang berurutan.
  const json = express.json({ limit: "16mb" });
  app.post("/mcp", mcpAuth(ctx), rateLimit(), json, handler);
  // Fallback secret-path: /mcp/<token>
  app.post("/mcp/:secret", (req, res, next) => {
    if (req.params.secret && tokenMatches(req.params.secret, ctx.token)) return next();
    return res.status(401).json({ error: "unauthorized" });
  }, rateLimit(), json, handler);
  const notAllowed = (_req: Request, res: Response) => res.status(405).json({ error: "method not allowed", hint: "Gunakan POST dengan JSON-RPC (stateless). GET hanya untuk transport SSE stateful." });
  app.get("/mcp", notAllowed);
  app.get("/mcp/:secret", notAllowed);
  app.delete("/mcp", notAllowed);
}