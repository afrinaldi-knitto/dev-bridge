import { describe, expect, it } from "vitest";
import { installSupervisedTunnelProxy } from "../src/server/supervisor/workerLink.js";

describe("proxy tunnel worker", () => {
  it("publicUrl mengikuti status tunnel dari master", () => {
    const ctx = { tunnel: {} as { publicUrl?: string }, bus: { emitEvent: () => {} } };
    const send = process.send;
    process.send = () => true;
    const link = installSupervisedTunnelProxy(ctx as any);
    const emit = (publicUrl: string | null) =>
      process.emit("message", { type: "tunnel.status", info: { publicUrl } }, undefined);
    try {
      emit("https://contoh.ts.net");
      expect(ctx.tunnel.publicUrl).toBe("https://contoh.ts.net");
      emit(null);
      expect(ctx.tunnel.publicUrl).toBeUndefined();
    } finally {
      link.dispose();
      process.send = send;
    }
  });
});
