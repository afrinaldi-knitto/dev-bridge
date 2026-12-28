import type { Express, NextFunction, Request, Response } from "express";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { tokenMatches } from "../auth/bearer.js";
import type { Ctx } from "../context.js";
import type { ProjectHost } from "../core/projectHost.js";
import { ToolError } from "../core/pathGuard.js";
import { originOf } from "../http/oauthRoutes.js";
import { buildServer } from "./buildServer.js";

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

export function mountMcp(app: Express, ctx: Ctx, host?: ProjectHost) {
  const handler = async (req: Request, res: Response) => {
    const identity = res.locals.devbridgeAgent as { id: string; label: string } | undefined;
    const principal = identity ?? { id: "static:shared", label: "Shared static bearer" };
    const agentId = principal.id;
    let runtime: Ctx = ctx;
    if (host) {
      const profile = host.agents.ensureProfile(principal);
      if (profile.revoked) {
        return res.status(403).json({ error: "agent_revoked", hint: "Akses agent ini sudah dicabut oleh pemilik mesin." });
      }
      const resolved = await host.resolveForAgent(agentId).catch((e) => {
        if (e instanceof ToolError) return { error: e } as const;
        throw e;
      });
      if ("error" in resolved) {
        const err = resolved.error;
        return res.status(err.code === "PROJECT_NOT_ASSIGNED" ? 403 : 400).json({ error: err.code, message: err.message, hint: (err.extra as any)?.hint });
      }
      if (resolved.access === "not_assigned") {
        return res.status(403).json({ error: "not_assigned", hint: "Belum ada project yang di-assign ke agent ini. Pemilik mesin dapat menambahkan project dan meng-assign melalui UI DevBridge (kartu Agents & Akses)." });
      }
      if (resolved.access === "selection_required") {
        res.set("x-devbridge-project-selection", "required");
      }
      if (resolved.runtime) runtime = resolved.runtime;
    }
    const inflight = host ? host.mcpInflight : runtime.mcpInflight;
    inflight.count++;
    try {
      await runtime.agents.withAgent(principal, async () => {
        const server = buildServer(runtime, host);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on("close", () => {
          transport.close().catch(() => {});
          server.close().catch(() => {});
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      });
    } finally {
      inflight.count = Math.max(0, inflight.count - 1);
    }
  };
  const json = express.json({ limit: "16mb" });
  app.post("/mcp", rateLimit(), mcpAuth(ctx), json, handler);
  app.post("/mcp/:secret", rateLimit(), (req, res, next) => {
    if (ctx.config.allowSecretPath === false) return res.status(404).json({ error: "not_found", hint: "Secret-path dimatikan (allowSecretPath=false). Gunakan header Authorization Bearer atau OAuth." });
    if (req.params.secret && tokenMatches(req.params.secret, ctx.token)) { res.locals.devbridgeAgent = { id: "static:shared", label: "Shared static bearer" }; return next(); }
    return res.status(401).json({ error: "unauthorized" });
  }, json, handler);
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
