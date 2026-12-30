import { describe, expect, it } from "vitest";
import { parseTailscaleFunnelUrl, probeTunnelDns } from "../src/server/tunnel/tunnelManager.js";

describe("probeTunnelDns", () => {
  it("mengembalikan resolved bila DNS muncul pada percobaan berikutnya", async () => {
    let calls = 0;
    const res = await probeTunnelDns("demo.trycloudflare.com", {
      attempts: 3,
      delayMs: 0,
      resolver: async () => {
        calls++;
        if (calls < 2) {
          const err = new Error("not found") as NodeJS.ErrnoException;
          err.code = "ENOTFOUND";
          throw err;
        }
        return ["104.16.230.132"];
      },
    });
    expect(res).toBe("resolved");
    expect(calls).toBe(2);
  });

  it("mengembalikan nxdomain bila seluruh percobaan menghasilkan ENOTFOUND", async () => {
    let calls = 0;
    const res = await probeTunnelDns("dead.trycloudflare.com", {
      attempts: 3,
      delayMs: 0,
      resolver: async () => {
        calls++;
        const err = new Error("not found") as NodeJS.ErrnoException;
        err.code = "ENOTFOUND";
        throw err;
      },
    });
    expect(res).toBe("nxdomain");
    expect(calls).toBe(3);
  });

  it("mengembalikan unknown bila terjadi error jaringan/timeout non-NXDOMAIN", async () => {
    const res = await probeTunnelDns("slow.trycloudflare.com", {
      attempts: 3,
      delayMs: 0,
      resolver: async () => {
        const err = new Error("timeout") as NodeJS.ErrnoException;
        err.code = "ETIMEOUT";
        throw err;
      },
    });
    expect(res).toBe("unknown");
  });

  it("berhenti lebih awal bila dibatalkan", async () => {
    let calls = 0;
    const res = await probeTunnelDns("cancel.trycloudflare.com", {
      attempts: 4,
      delayMs: 0,
      isCancelled: () => calls >= 1,
      resolver: async () => {
        calls++;
        const err = new Error("not found") as NodeJS.ErrnoException;
        err.code = "ENOTFOUND";
        throw err;
      },
    });
    expect(res).toBe("unknown");
    expect(calls).toBe(1);
  });
});

describe("parseTailscaleFunnelUrl", () => {
  it("mengekstrak URL HTTPS *.ts.net tanpa trailing slash", () => {
    expect(parseTailscaleFunnelUrl("Available on the internet:\nhttps://dev-pc.tail1234.ts.net/")).toBe("https://dev-pc.tail1234.ts.net");
    expect(parseTailscaleFunnelUrl("https://my-machine.example.ts.net (funnel on)")).toBe("https://my-machine.example.ts.net");
  });

  it("mengembalikan null untuk baris tanpa URL *.ts.net", () => {
    expect(parseTailscaleFunnelUrl("Tailscale Funnel requires login")).toBeNull();
    expect(parseTailscaleFunnelUrl("https://example.trycloudflare.com")).toBeNull();
    expect(parseTailscaleFunnelUrl("http://127.0.0.1:7777")).toBeNull();
  });
});
