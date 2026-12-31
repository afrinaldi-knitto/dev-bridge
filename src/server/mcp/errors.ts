import { GuardError, ToolError } from "../core/pathGuard.js";

export function toErrorPayload(e: unknown): Record<string, unknown> {
  if (e instanceof ToolError) return e.toJSON();
  if (e instanceof GuardError) return { error: e.code, message: e.message, ...(e.extra ?? {}) };
  const msg = e instanceof Error ? e.message : String(e);
  // Error fs umum yang actionable untuk agent
  if ((e as any)?.code === "ENOENT") return { error: "NOT_FOUND", message: msg, hint: "Periksa path; gunakan list_files untuk melihat isi root." };
  return { error: "INTERNAL", message: msg };
}

export function textResult(payload: unknown, isError = false) {
  // JSON KOMPAK (tanpa indent): pretty-print membuang ~10-20% token di setiap respons.
  return {
    content: [{ type: "text" as const, text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
    // Sertakan objek asli agar klien MCP yang mengandalkan structuredContent tetap menerima data.
    ...(payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? { structuredContent: payload as Record<string, unknown> }
      : {}),
    ...(isError ? { isError: true } : {}),
  };
}

export function multiContentResult(
  payload: unknown,
  images: Array<{ data: string; mimeType: "image/png" | "image/jpeg" }>,
  isError = false,
) {
  return {
    content: [
      { type: "text" as const, text: typeof payload === "string" ? payload : JSON.stringify(payload) },
      ...images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
    ],
    ...(payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? { structuredContent: payload as Record<string, unknown> }
      : {}),
    ...(isError ? { isError: true } : {}),
  };
}
