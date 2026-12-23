import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/** Ambil isi satu fungsi top-level dari script inline UI (dibatasi fungsi/komentar berikutnya). */
function fnBody(src: string, name: string): string {
  const re = new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{`);
  const m = re.exec(src);
  if (!m) return "";
  const start = m.index + m[0].length;
  const rest = src.slice(start);
  const end = rest.search(/\n(?:async )?function |\n\(function |\n\/\* ---------------- /);
  return end >= 0 ? rest.slice(0, end) : rest;
}

async function uiSource(): Promise<string> {
  return readFile(new URL("../public/index.html", import.meta.url), "utf8");
}

describe("UI: posisi scroll tidak tereset oleh update", () => {
  it("preserveUiState mendukung render async (restore setelah DOM final)", async () => {
    const body = fnBody(await uiSource(), "preserveUiState");
    expect(body).toContain("finally(restore)");
  });

  it("kartu Persetujuan ikut memulihkan scroll container induknya (approvalsScroll)", async () => {
    const ui = await uiSource();
    expect(fnBody(ui, "renderApprovals")).toContain('$("#approvalsScroll")');
    expect(fnBody(ui, "renderOauthPending")).toContain('$("#approvalsScroll")');
  });

  it("render MCP, daftar task, dan workplan dibungkus preserveUiState", async () => {
    const ui = await uiSource();
    for (const fn of ["renderMcpDiscoveryView", "renderMcpServers", "renderTasks", "renderWorkplan"]) {
      expect(fnBody(ui, fn), fn).toContain("preserveUiState");
    }
  });

  it("smart discovery MCP hanya memindai setelah pengguna menekan Pindai", async () => {
    const body = fnBody(await uiSource(), "renderMcpServers");
    expect(body).toContain("if (opts.refreshDiscover && mcpDiscoveryLoaded)");
    expect(body).not.toContain("|| !mcpDiscoveryLoaded");
  });

  it("terminal hanya auto-follow saat pengguna masih di dasar", async () => {
    const ui = await uiSource();
    expect(fnBody(ui, "appendTerminal")).toContain("nearBottom(o)");
    expect(fnBody(ui, "renderTerminal")).toContain("nearBottom(o)");
  });
});
