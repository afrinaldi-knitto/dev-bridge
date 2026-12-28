import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import treeKill from "tree-kill";
import { resolveCommand } from "./commandEnv.js";
import { resolveSafeDetailed, ToolError } from "./pathGuard.js";

export interface ViewportSpec {
  name: string;
  width: number;
  height: number;
}

export interface UiOverlapIssue {
  a: string;
  b: string;
  overlapPx: { width: number; height: number };
  aRect: { x: number; y: number; width: number; height: number };
  bRect: { x: number; y: number; width: number; height: number };
}

export interface UiViewportReport {
  viewport: ViewportSpec;
  url: string;
  ok: boolean;
  documentSize: { width: number; height: number };
  horizontalOverflowPx: number;
  overflowingElements: Array<{ selector: string; right: number; left: number; viewportWidth: number }>;
  overlaps: UiOverlapIssue[];
  clippedElements: Array<{ selector: string; scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number }>;
  brokenImages: string[];
  tinyControls: Array<{ selector: string; width: number; height: number }>;
  consoleErrors: string[];
  runtimeErrors: string[];
  visibleElementCount: number;
  screenshotCaptured: boolean;
}

export interface UiInspectResult {
  report: {
    ok: boolean;
    target: string;
    browser: string;
    viewports: UiViewportReport[];
    totalIssues: number;
    summary: string;
    screenshots: Array<{ viewport: string; mimeType: "image/png" | "image/jpeg"; bytes: number }>;
  };
  images: Array<{ data: string; mimeType: "image/png" | "image/jpeg" }>;
}

export interface UiInspectOptions {
  root: string;
  denylist: string[];
  filePath?: string;
  url?: string;
  viewports?: ViewportSpec[];
  waitMs?: number;
  screenshot?: "desktop" | "all" | "none";
  timeoutMs?: number;
  beforeSpawn?: () => void;
}

const DEFAULT_VIEWPORTS: ViewportSpec[] = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
];

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Validasi ketat agar browser headless hanya membuka dev server lokal (anti-SSRF). */
export function assertLoopbackHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ToolError("INVALID_ARGS", `URL tidak valid: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError("DENIED_PATH", `Skema URL tidak diizinkan (${parsed.protocol}); hanya http:// atau https:// lokal yang didukung.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ToolError("DENIED_PATH", `Host non-lokal ditolak (${host}). inspect_ui_layout hanya boleh membuka file project atau server lokal (localhost/127.0.0.1).`);
  }
  return parsed;
}

/** Cari browser Chromium/Edge/Chrome yang sudah terpasang di mesin tanpa dependensi npm tambahan. */
export function findLocalBrowser(): string | null {
  const fromEnv = process.env.DEVBRIDGE_BROWSER_PATH?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = process.env.LocalAppData || "";
    const candidates = [
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      local ? path.join(local, "Google", "Chrome", "Application", "chrome.exe") : "",
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    ].filter(Boolean);
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }

  if (process.platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }

  for (const bin of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    const found = resolveCommand(bin);
    if (found && existsSync(found)) return found;
  }
  return null;
}

/** Server statis lokal sementara (127.0.0.1 saja) dengan pathGuard + denylist ketat untuk merender file HTML project. */
async function startRootStaticServer(
  root: string,
  denylist: string[],
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const rawPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
      const rel = rawPath || "index.html";
      const { abs } = await resolveSafeDetailed(root, rel, denylist);
      const st = await stat(abs);
      if (!st.isFile()) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      if (st.size > 20_000_000) {
        res.statusCode = 413;
        res.end("File too large");
        return;
      }
      const ext = path.extname(abs).toLowerCase();
      res.setHeader("Content-Type", MIME_MAP[ext] ?? "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      res.end(await readFile(abs));
    } catch (e: any) {
      const code = e?.code;
      res.statusCode = code === "OUTSIDE_ROOT" || code === "DENIED_PATH" ? 403 : 404;
      res.end("Denied or not found");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function killProcessTree(child: ChildProcess | null): void {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try {
    treeKill(pid, "SIGKILL", () => {});
  } catch {
    try { child?.kill("SIGKILL"); } catch { /* abaikan */ }
  }
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private listeners = new Map<string, Set<(params: any) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === "number") {
          const slot = this.pending.get(msg.id);
          if (!slot) return;
          clearTimeout(slot.timer);
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else slot.resolve(msg.result);
        } else if (typeof msg.method === "string") {
          const set = this.listeners.get(msg.method);
          if (set) for (const fn of set) fn(msg.params);
        }
      } catch { /* abaikan frame rusak */ }
    });
    ws.addEventListener("close", () => {
      for (const [id, slot] of this.pending) {
        clearTimeout(slot.timer);
        slot.reject(new Error("Koneksi CDP tertutup"));
        this.pending.delete(id);
      }
    });
  }

  static connect(wsUrl: string, timeoutMs = 8000): Promise<CdpClient> {
    if (typeof globalThis.WebSocket !== "function") {
      return Promise.reject(new ToolError("INTERNAL", "Runtime Node.js ini belum memiliki global WebSocket (dibutuhkan Node >= 22 untuk inspect_ui_layout)."));
    }
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* abaikan */ }
        reject(new Error("Timeout saat menyambungkan ke browser DevTools."));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Gagal menyambungkan WebSocket CDP ke browser headless."));
      }, { once: true });
    });
  }

  on(method: string, fn: (params: any) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) { set = new Set(); this.listeners.set(method, set); }
    set.add(fn);
    return () => { set!.delete(fn); };
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  close(): void {
    try { this.ws.close(); } catch { /* abaikan */ }
  }
}

/**
 * Script audit geometri DOM deterministik: mendeteksi komponen saling bertumpuk (overlap),
 * horizontal overflow, teks terpotong tak disengaja, gambar rusak, dan kontrol terlampau kecil.
 */
const DOM_AUDIT_SCRIPT = `(() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const round = (n) => Math.round(n * 10) / 10;
  const labelOf = (el) => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? "#" + el.id : "";
    const cls = typeof el.className === "string"
      ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join("")
      : "";
    const txt = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "")
      .replace(/\\s+/g, " ").trim().slice(0, 32);
    return tag + id + cls + (txt ? ' ("' + txt + '")' : "");
  };
  const isVisibleStyle = (cs) =>
    cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.01;

  // Hitung kotak tampil aktual setelah terpotong ancestor overflow hidden/scroll/auto/clip.
  const clippedVisibleRect = (el) => {
    const cs = getComputedStyle(el);
    if (!isVisibleStyle(cs)) return null;
    const raw = el.getBoundingClientRect();
    if (raw.width < 1 || raw.height < 1) return null;
    let left = raw.left, top = raw.top, right = raw.right, bottom = raw.bottom;
    let p = el.parentElement;
    while (p && p !== document.documentElement) {
      const pcs = getComputedStyle(p);
      if (!isVisibleStyle(pcs)) return null;
      const ovx = pcs.overflowX, ovy = pcs.overflowY;
      if (ovx === "hidden" || ovx === "clip" || ovx === "auto" || ovx === "scroll"
        || ovy === "hidden" || ovy === "clip" || ovy === "auto" || ovy === "scroll") {
        const pr = p.getBoundingClientRect();
        if (ovx !== "visible") { left = Math.max(left, pr.left); right = Math.min(right, pr.right); }
        if (ovy !== "visible") { top = Math.max(top, pr.top); bottom = Math.min(bottom, pr.bottom); }
        if (right - left < 1 || bottom - top < 1) return null;
      }
      p = p.parentElement;
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top, raw, cs };
  };

  const hasScrollableXAncestor = (el) => {
    let p = el.parentElement;
    while (p && p !== document.documentElement) {
      const ovx = getComputedStyle(p).overflowX;
      if ((ovx === "auto" || ovx === "scroll") && p.scrollWidth > p.clientWidth + 2) return true;
      p = p.parentElement;
    }
    return false;
  };

  const hasDirectText = (el) => {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.textContent && n.textContent.trim().length > 0) return true;
    }
    return false;
  };

  const INTERACTIVE = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA"]);
  const FOREGROUND = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "H1", "H2", "H3", "H4", "H5", "H6", "IMG", "SVG", "CANVAS", "LABEL", "TH", "TD"]);

  // Jika ada modal/dialog terbuka, audit di dalam dialog teratas saja agar backdrop tidak memicu overlap palsu.
  const openDialog = [...document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]')]
    .filter((el) => isVisibleStyle(getComputedStyle(el)))
    .pop();
  const scopeRoot = openDialog || document.body;
  const all = scopeRoot ? [...scopeRoot.querySelectorAll("*")] : [];

  const candidates = [];
  const overflowingElements = [];
  const clippedElements = [];
  const brokenImages = [];
  const tinyControls = [];
  let visibleElementCount = 0;

  for (const el of all) {
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "META" || tag === "LINK" || tag === "BR" || tag === "OPTION") continue;
    const vr = clippedVisibleRect(el);
    if (!vr) continue;
    visibleElementCount++;

    // 1. Overflow horizontal terhadap viewport
    if (overflowingElements.length < 15 && !hasScrollableXAncestor(el)) {
      if (vr.right > vw + 1.5 || vr.left < -1.5) {
        if (FOREGROUND.has(tag) || hasDirectText(el) || el.children.length === 0) {
          overflowingElements.push({
            selector: labelOf(el),
            right: round(vr.right),
            left: round(vr.left),
            viewportWidth: vw,
          });
        }
      }
    }

    // 2. Gambar rusak
    if (tag === "IMG" && brokenImages.length < 10) {
      const img = el;
      if (img.complete && img.naturalWidth === 0) brokenImages.push(labelOf(el) + " src=" + (img.getAttribute("src") || "(kosong)"));
    }

    // 3. Kontrol interaktif kolaps/terlampau kecil
    if (INTERACTIVE.has(tag) && !(tag === "INPUT" && el.getAttribute("type") === "hidden") && tinyControls.length < 10) {
      if (vr.raw.width < 12 || vr.raw.height < 12) {
        tinyControls.push({ selector: labelOf(el), width: round(vr.raw.width), height: round(vr.raw.height) });
      }
    }

    // 4. Teks/konten terpotong diam-diam (overflow hidden/clip tanpa ellipsis)
    if (clippedElements.length < 15) {
      const ovx = vr.cs.overflowX, ovy = vr.cs.overflowY;
      const isEllipsis = vr.cs.textOverflow === "ellipsis";
      const txt = (el.innerText || "").trim();
      if (txt.length > 0 && !isEllipsis && ((ovx === "hidden" || ovx === "clip") && el.scrollWidth > el.clientWidth + 4 || (ovy === "hidden" || ovy === "clip") && el.scrollHeight > el.clientHeight + 4)) {
        // Hanya laporkan elemen konten atau kartu dengan teks langsung agar wrapper luar tidak dobel
        if (hasDirectText(el) || FOREGROUND.has(tag)) {
          clippedElements.push({
            selector: labelOf(el),
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
          });
        }
      }
    }

    // 5. Kandidat deteksi tumpang-tindih (hanya elemen konten/interaktif nyata, maks 320 elemen)
    if (candidates.length < 320) {
      const directTxt = hasDirectText(el);
      const isDecorative = vr.cs.pointerEvents === "none" && !directTxt;
      if (!isDecorative && (FOREGROUND.has(tag) || directTxt)) {
        candidates.push({
          el,
          label: labelOf(el),
          r: vr,
          area: vr.width * vr.height,
        });
      }
    }
  }

  // Bandingkan pasangan non-ancestor untuk deteksi komponen bertumpuk nyata (>=6x6px & >=12% luas elemen kecil)
  const overlaps = [];
  for (let i = 0; i < candidates.length && overlaps.length < 20; i++) {
    const a = candidates[i];
    for (let j = i + 1; j < candidates.length && overlaps.length < 20; j++) {
      const b = candidates[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const iw = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      if (iw < 6) continue;
      const ih = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (ih < 6) continue;
      const minArea = Math.min(a.area, b.area);
      if (minArea <= 0 || (iw * ih) / minArea < 0.12) continue;
      overlaps.push({
        a: a.label,
        b: b.label,
        overlapPx: { width: round(iw), height: round(ih) },
        aRect: { x: round(a.r.left), y: round(a.r.top), width: round(a.r.width), height: round(a.r.height) },
        bRect: { x: round(b.r.left), y: round(b.r.top), width: round(b.r.width), height: round(b.r.height) },
      });
    }
  }

  const docWidth = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
  const docHeight = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  return {
    href: window.location.href,
    documentSize: { width: Math.round(docWidth), height: Math.round(docHeight) },
    horizontalOverflowPx: Math.max(0, Math.round(docWidth - vw)),
    overflowingElements,
    overlaps,
    clippedElements,
    brokenImages,
    tinyControls,
    visibleElementCount,
  };
})()`;

/**
 * Jalankan browser headless lokal via CDP untuk mengaudit tata letak (overlap, overflow,
 * teks terpotong, gambar rusak, error JS) + opsional mengambil screenshot visual.
 */
export async function inspectUiLayout(opts: UiInspectOptions): Promise<UiInspectResult> {
  if (!opts.filePath && !opts.url) {
    throw new ToolError("INVALID_ARGS", "Berikan salah satu: `path` (file HTML di dalam project) atau `url` (server lokal http://127.0.0.1 / localhost).");
  }
  if (opts.filePath && opts.url) {
    throw new ToolError("INVALID_ARGS", "Pilih salah satu saja: `path` ATAU `url`, bukan keduanya.");
  }

  const browserPath = findLocalBrowser();
  if (!browserPath) {
    throw new ToolError("NOT_FOUND", "Browser Chromium/Chrome/Edge lokal tidak ditemukan untuk inspect_ui_layout.", {
      hint: "Pasang Google Chrome atau Microsoft Edge, atau set env DEVBRIDGE_BROWSER_PATH ke path executable browser.",
    });
  }

  const viewports = (opts.viewports?.length ? opts.viewports : DEFAULT_VIEWPORTS).slice(0, 3).map((v) => ({
    name: String(v.name || `${v.width}x${v.height}`).slice(0, 32),
    width: Math.max(240, Math.min(2560, Math.round(v.width))),
    height: Math.max(320, Math.min(2400, Math.round(v.height))),
  }));
  const waitMs = Math.max(0, Math.min(5000, opts.waitMs ?? 300));
  const screenshotMode = opts.screenshot ?? "desktop";
  const timeoutMs = Math.max(5_000, Math.min(45_000, opts.timeoutMs ?? 25_000));

  let staticServer: { port: number; close: () => Promise<void> } | null = null;
  let targetUrl = "";
  let targetDisplay = "";

  if (opts.filePath) {
    const { abs, realRoot } = await resolveSafeDetailed(opts.root, opts.filePath, opts.denylist);
    const st = await stat(abs).catch(() => null);
    if (!st?.isFile()) throw new ToolError("NOT_FOUND", `File UI tidak ditemukan: ${opts.filePath}`);
    const relPosix = path.relative(realRoot, abs).split(path.sep).join("/");
    staticServer = await startRootStaticServer(realRoot, opts.denylist);
    targetUrl = `http://127.0.0.1:${staticServer.port}/${relPosix.split("/").map(encodeURIComponent).join("/")}`;
    targetDisplay = relPosix;
  } else {
    const parsed = assertLoopbackHttpUrl(opts.url!);
    targetUrl = parsed.toString();
    targetDisplay = targetUrl;
  }

  const rawProfileDir = await mkdtemp(path.join(tmpdir(), "devbridge-ui-inspect-"));
  const profileDir = await realpath(rawProfileDir).catch(() => rawProfileDir);
  let child: ChildProcess | null = null;
  let cdp: CdpClient | null = null;

  try {
    opts.beforeSpawn?.();
    // Di Windows, Chrome/Edge 136+ memverifikasi --user-data-dir terhadap profil sistem
    // (%USERPROFILE%/AppData/Local). Jika USERPROFILE diubah oleh wrapper/test sementara
    // LOCALAPPDATA masih menunjuk profil OS asli, samakan USERPROFILE proses browser
    // (profil data tetap terisolasi penuh di --user-data-dir temporer).
    const browserEnv: NodeJS.ProcessEnv = { ...process.env };
    if (process.platform === "win32" && browserEnv.LOCALAPPDATA) {
      const m = browserEnv.LOCALAPPDATA.match(/^(.+)[\\/]+AppData[\\/]+Local[\\/]*$/i);
      if (m && m[1] && existsSync(m[1])) {
        browserEnv.USERPROFILE = m[1];
      }
    }
    child = spawn(
      browserPath,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--metrics-recording-only",
        "--mute-audio",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"], env: browserEnv, windowsHide: true },
    );

    // Tunggu DevTools port dari stderr browser ATAU file DevToolsActivePort di profileDir.
    const debugPort = await new Promise<number>((resolve, reject) => {
      let buf = "";
      let done = false;
      const finish = (err: Error | null, port?: number) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(portPoller);
        if (err) reject(err);
        else resolve(port!);
      };
      const timer = setTimeout(
        () => finish(new ToolError("INTERNAL", `Browser headless gagal siap tepat waktu (timeout DevTools)${buf.trim() ? `: ${buf.trim().slice(-240)}` : "."}`)),
        Math.min(12_000, timeoutMs),
      );
      const portPoller = setInterval(async () => {
        try {
          const text = await readFile(path.join(profileDir, "DevToolsActivePort"), "utf8");
          const port = Number(text.split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(port) && port > 0) finish(null, port);
        } catch { /* file belum ditulis */ }
      }, 100);
      portPoller.unref?.();
      child!.stderr?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//i) || buf.match(/DevTools listening on ws:\/\/\[::1\]:(\d+)\//i);
        if (m) finish(null, Number(m[1]));
      });
      child!.once("error", (err) => finish(new ToolError("INTERNAL", `Gagal menjalankan browser headless: ${err.message}`)));
      child!.once("exit", (code) => finish(new ToolError("INTERNAL", `Browser headless berhenti lebih awal (exit=${code ?? "null"}): ${buf.slice(-300)}`)));
    });

    // Ambil page target WebSocket URL.
    let pageWsUrl = "";
    const deadline = Date.now() + 5000;
    while (!pageWsUrl && Date.now() < deadline) {
      try {
        const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          pageWsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch { /* tunggu sebentar */ }
      await new Promise((r) => setTimeout(r, 80));
    }
    if (!pageWsUrl) throw new ToolError("INTERNAL", "Target halaman DevTools tidak ditemukan.");

    cdp = await CdpClient.connect(pageWsUrl, 8000);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const viewportReports: UiViewportReport[] = [];
    const images: Array<{ data: string; mimeType: "image/png" | "image/jpeg" }> = [];
    const screenshotMeta: Array<{ viewport: string; mimeType: "image/png" | "image/jpeg"; bytes: number }> = [];

    for (let idx = 0; idx < viewports.length; idx++) {
      const vp = viewports[idx]!;
      const consoleErrors: string[] = [];
      const runtimeErrors: string[] = [];

      const unsubConsole = cdp.on("Runtime.consoleAPICalled", (p) => {
        if (p?.type === "error") {
          const text = Array.isArray(p.args)
            ? p.args.map((a: any) => a?.value ?? a?.description ?? "").filter(Boolean).join(" ")
            : "";
          if (text && consoleErrors.length < 15) consoleErrors.push(text.slice(0, 300));
        }
      });
      const unsubExc = cdp.on("Runtime.exceptionThrown", (p) => {
        const desc = p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || "Runtime exception";
        if (runtimeErrors.length < 15) runtimeErrors.push(String(desc).slice(0, 300));
      });

      try {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: vp.width < 600,
        });

        let loadResolve: () => void = () => {};
        const loadDone = new Promise<void>((r) => { loadResolve = r; });
        const unsubLoad = cdp.on("Page.loadEventFired", () => loadResolve());
        try {
          const nav = await cdp.send("Page.navigate", { url: targetUrl }, 12_000);
          if (nav?.errorText) {
            throw new ToolError("INTERNAL", `Gagal memuat ${targetDisplay}: ${nav.errorText}`);
          }
          await Promise.race([
            loadDone,
            new Promise<void>((r) => setTimeout(r, 8000)),
          ]);
        } finally {
          unsubLoad();
        }

        // Tunggu font & layout settle.
        await cdp.send("Runtime.evaluate", {
          expression: "(document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(() => true)",
          awaitPromise: true,
          returnByValue: true,
        }, 4000).catch(() => {});
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

        const evalRes = await cdp.send("Runtime.evaluate", {
          expression: DOM_AUDIT_SCRIPT,
          returnByValue: true,
        }, 8000);
        if (evalRes?.exceptionDetails) {
          throw new ToolError("INTERNAL", `Gagal mengevaluasi audit DOM: ${evalRes.exceptionDetails.text ?? "error"}`);
        }
        const audit = evalRes?.result?.value as {
          href: string;
          documentSize: { width: number; height: number };
          horizontalOverflowPx: number;
          overflowingElements: UiViewportReport["overflowingElements"];
          overlaps: UiOverlapIssue[];
          clippedElements: UiViewportReport["clippedElements"];
          brokenImages: string[];
          tinyControls: UiViewportReport["tinyControls"];
          visibleElementCount: number;
        };

        // Pastikan halaman tidak me-redirect ke host non-lokal.
        if (audit?.href && audit.href !== "about:blank") {
          assertLoopbackHttpUrl(audit.href);
        }

        const wantShot = screenshotMode === "all" || (screenshotMode === "desktop" && idx === 0);
        let screenshotCaptured = false;
        if (wantShot) {
          let shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, 10_000);
          let mimeType: "image/png" | "image/jpeg" = "image/png";
          let data = String(shot?.data ?? "");
          let bytes = Math.floor((data.length * 3) / 4);
          if (bytes > 900_000) {
            shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 78, captureBeyondViewport: false }, 10_000);
            mimeType = "image/jpeg";
            data = String(shot?.data ?? "");
            bytes = Math.floor((data.length * 3) / 4);
          }
          if (data) {
            images.push({ data, mimeType });
            screenshotMeta.push({ viewport: vp.name, mimeType, bytes });
            screenshotCaptured = true;
          }
        }

        const vpOk =
          audit.overlaps.length === 0 &&
          audit.horizontalOverflowPx === 0 &&
          audit.clippedElements.length === 0 &&
          audit.brokenImages.length === 0 &&
          runtimeErrors.length === 0;

        viewportReports.push({
          viewport: vp,
          url: targetDisplay,
          ok: vpOk,
          documentSize: audit.documentSize,
          horizontalOverflowPx: audit.horizontalOverflowPx,
          overflowingElements: audit.overflowingElements,
          overlaps: audit.overlaps,
          clippedElements: audit.clippedElements,
          brokenImages: audit.brokenImages,
          tinyControls: audit.tinyControls,
          consoleErrors,
          runtimeErrors,
          visibleElementCount: audit.visibleElementCount,
          screenshotCaptured,
        });
      } finally {
        unsubConsole();
        unsubExc();
      }
    }

    const totalIssues = viewportReports.reduce(
      (n, r) =>
        n +
        r.overlaps.length +
        (r.horizontalOverflowPx > 0 ? 1 : 0) +
        r.clippedElements.length +
        r.brokenImages.length +
        r.runtimeErrors.length,
      0,
    );
    const allOk = viewportReports.every((r) => r.ok);
    const summary = allOk
      ? `Bersih di ${viewportReports.length} viewport: 0 komponen bertumpuk, 0 overflow horizontal, 0 teks terpotong, 0 gambar rusak.`
      : `Ditemukan ${totalIssues} masalah layout/tampilan (${viewportReports.map((r) => `${r.viewport.name}: overlap=${r.overlaps.length}, overflowX=${r.horizontalOverflowPx}px, clipped=${r.clippedElements.length}, brokenImg=${r.brokenImages.length}, jsErr=${r.runtimeErrors.length}`).join(" | ")}). Perbaiki CSS/struktur layout lalu panggil inspect_ui_layout ulang.`;

    return {
      report: {
        ok: allOk,
        target: targetDisplay,
        browser: path.basename(browserPath),
        viewports: viewportReports,
        totalIssues,
        summary,
        screenshots: screenshotMeta,
      },
      images,
    };
  } finally {
    cdp?.close();
    killProcessTree(child);
    await staticServer?.close().catch(() => {});
    // Beri jeda singkat agar Windows melepas handle file profil browser sebelum hapus folder temp.
    await new Promise((r) => setTimeout(r, 150));
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {});
  }
}
