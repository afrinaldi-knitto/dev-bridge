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

  it("Aktivitas terakhir tidak meremukkan tinggi baris dan dapat di-scroll setelah max-height", async () => {
    const ui = await uiSource();
    const itemRule = ui.match(/\.activity-list > div \{([^}]+)\}/)?.[1] ?? "";
    expect(itemRule).toContain("flex:none");
    expect(itemRule).not.toContain("overflow:hidden");
    expect(itemRule).not.toContain("nowrap");
    expect(ui).toMatch(/#activity \{[^}]*max-height:\d+px/);
    expect(ui).toContain('id="activity" class="activity-list card-scroll mono"');
  });

  it("custom scrollbar diterapkan global, bukan hanya pada .card-scroll", async () => {
    const ui = await uiSource();
    expect(ui).toContain("*::-webkit-scrollbar { width:6px; height:6px; }");
    expect(ui).toContain("*::-webkit-scrollbar-thumb { background:#2A3850; border-radius:999px; }");
    expect(ui).toContain("*::-webkit-scrollbar-button { display:none;");
    expect(ui).toContain("* { scrollbar-width:thin; scrollbar-color:#2A3850 transparent; }");
  });

  it("hapus project dapat memilih project langsung dari dialog tanpa ganti project aktif", async () => {
    const ui = await uiSource();
    expect(ui).toContain('id="removeProjectDlg"');
    expect(ui).toContain('id="removeProjectList"');
    expect(ui).toContain('id="removeProjectCancel"');
    expect(ui).toContain('id="removeProjectSelectAll"');
    expect(ui).toContain('id="removeProjectCount"');
    expect(ui).toContain('id="removeProjectSelected"');
    const modalBody = fnBody(ui, "openRemoveProjectModal");
    expect(modalBody).toContain("data-rm-project=");
    expect(modalBody).toContain("data-rm-check=");
    expect(modalBody).toContain("confirmRemoveProject(target)");
    expect(modalBody).toContain("confirmRemoveProjects(targets)");
    expect(fnBody(ui, "confirmRemoveProject")).toContain('/api/projects/" + encodeURIComponent(target.id)');
    expect(fnBody(ui, "confirmRemoveProjects")).toContain('/api/projects/" + encodeURIComponent(target.id)');
  });
});
