import { createHash } from "node:crypto";

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export type Eol = "\n" | "\r\n";

export function detectEol(raw: string): Eol {
  const crlf = (raw.match(/\r\n/g) ?? []).length;
  const lf = (raw.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? "\r\n" : "\n";
}

export function detectBom(raw: string): boolean {
  return raw.charCodeAt(0) === 0xfeff;
}

export function normalizeEol(s: string): string {
  return s.replace(/\r\n/g, "\n");
}

export function restoreEol(s: string, eol: Eol, bom: boolean): string {
  const out = eol === "\r\n" ? s.replace(/\n/g, "\r\n") : s;
  return bom && !out.startsWith("\uFEFF") ? "\uFEFF" + out : out;
}
