import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/** Perbandingan timing-safe token Bearer. */
export function tokenMatches(given: string, want: string): boolean {
  const g = Buffer.from(given);
  const w = Buffer.from(want);
  if (g.length !== w.length) return false;
  return timingSafeEqual(g, w);
}

export function bearerAuth(token: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const h = req.get("authorization") ?? "";
    const given = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    if (given && tokenMatches(given, token)) return next();
    res.status(401).json({ error: "unauthorized", hint: "Kirim header Authorization: Bearer <token>." });
  };
}
