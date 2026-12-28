import type { ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { atomicWrite } from "./atomicWrite.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolListChangedNotificationSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import treeKill from "tree-kill";
import type { EventBus } from "../util/eventBus.js";
import { redactSecrets } from "../util/redact.js";
import { RingBuffer } from "../util/ringBuffer.js";
import { resolveCommand } from "./commandEnv.js";
import { ToolError } from "./pathGuard.js";
import { resolveVaultRecord, sanitizeMcpDefForView, type McpScope, type ResolvedMcpServer } from "./mcpRegistry.js";
import { cleanEnv, portableSpawn } from "./taskRunner.js";
import type { VaultStore } from "./vault.js";

export const EXT_TOOL_PREFIX = "ext__";

export function formatExternalToolName(server: string, tool: string): string {
  return `${EXT_TOOL_PREFIX}${server}__${tool}`;
}

export function parseExternalToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith(EXT_TOOL_PREFIX)) return null;
  const rest = name.slice(EXT_TOOL_PREFIX.length);
  const sep = rest.indexOf("__");
  if (sep <= 0 || sep + 2 >= rest.length) return null;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}

export interface ExternalToolEntry {
  /** Nama ber-namespace untuk invoke_tool / describe_tool: ext__<server>__<tool>. */
  qualifiedName: string;
  server: string;
  tool: string;
  scope: McpScope;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean;
  annotations: Record<string, unknown>;
}

export type McpServerStatus = "idle" | "connecting" | "connected" | "disconnected" | "error" | "untrusted" | "disabled";

export interface McpServerSnapshot {
  name: string;
  scope: McpScope;
  transport: "stdio" | "http" | "sse";
  override: boolean;
  trusted: boolean;
  enabled: boolean;
  status: McpServerStatus;
  toolCount: number;
  lastError: string | null;
  stderrTail: string;
  lastConnectedAt: string | null;
  effectiveTransport: "stdio" | "http" | "sse" | null;
  def: ReturnType<typeof sanitizeMcpDefForView>;
}

interface ServerRuntime {
  spec: ResolvedMcpServer;
  client: Client | null;
  transport: Transport | null;
  childPid: number | null;
  effectiveTransport: "stdio" | "http" | "sse" | null;
  status: McpServerStatus;
  tools: ExternalToolEntry[];
  toolsStale: boolean;
  lastError: string | null;
  stderr: RingBuffer;
  lastConnectedAt: string | null;
  inFlightConnect: Promise<void> | null;
  manualDisconnected: boolean;
}

/**
 * Transport stdio khusus shim .cmd/.bat di Windows: memakai portableSpawn
 * (quoting cmd.exe + guard BatBadBut) karena StdioClientTransport bawaan SDK
 * tidak mendukung windowsVerbatimArguments.
 */
class WindowsCmdStdioTransport implements Transport {
  private child?: ChildProcess;
  private readBuffer = new ReadBuffer();
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(
    private opts: {
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd?: string;
      onStderr: (chunk: string) => void;
    },
  ) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  async start(): Promise<void> {
    if (this.child) throw new Error("WindowsCmdStdioTransport sudah berjalan");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const child = portableSpawn(this.opts.command, this.opts.args, {
        env: this.opts.env,
        cwd: this.opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;
      child.once("error", (err) => {
        if (!settled) { settled = true; reject(err); }
        this.onerror?.(err);
      });
      child.once("spawn", () => {
        if (!settled) { settled = true; resolve(); }
      });
      child.on("close", () => {
        this.child = undefined;
        this.onclose?.();
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        try {
          this.readBuffer.append(chunk);
          while (true) {
            const msg = this.readBuffer.readMessage();
            if (!msg) break;
            this.onmessage?.(msg);
          }
        } catch (err) {
          this.onerror?.(err as Error);
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        this.opts.onStderr(chunk.toString("utf8"));
      });
      child.stdin?.on("error", (err) => this.onerror?.(err));
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin) throw new Error("transport stdio belum terhubung");
    const line = serializeMessage(message);
    await new Promise<void>((resolve, reject) => {
      if (stdin.write(line)) resolve();
      else stdin.once("drain", () => resolve());
      stdin.once("error", reject);
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.readBuffer.clear();
    if (!child) return;
    try { child.stdin?.end(); } catch { /* abaikan */ }
    if (child.pid && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        child.once("close", finish);
        setTimeout(() => {
          if (child.exitCode === null && child.pid) {
            try { treeKill(child.pid, "SIGKILL", () => finish()); } catch { finish(); }
          } else {
            finish();
          }
        }, 500).unref?.();
      });
    }
  }
}

function killPidTree(pid: number, timeoutMs = 1500): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    try {
      treeKill(pid, "SIGKILL", () => {
        clearTimeout(timer);
        finish();
      });
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

function initialStatus(spec: ResolvedMcpServer): McpServerStatus {
  if (!spec.enabled) return "disabled";
  if (!spec.trusted) return "untrusted";
  return "idle";
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout setelah ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /secret|token|password|api[_-]?key|authorization/i.test(k) && typeof v === "string"
        ? "[REDACTED]"
        : redactDeep(v);
    }
    return out;
  }
  return value;
}

function truncateRedacted(text: string, maxBytes: number): string {
  const safe = redactSecrets(text);
  if (Buffer.byteLength(safe, "utf8") <= maxBytes) return safe;
  // Potong kasar berbasis karakter lalu pastikan aman UTF-8.
  let out = safe.slice(0, maxBytes);
  while (Buffer.byteLength(out, "utf8") > maxBytes - 32 && out.length > 0) {
    out = out.slice(0, Math.floor(out.length * 0.9));
  }
  return `${out}\n…[dipotong karena melebihi batas maxOutputBytes]`;
}

export class McpBridgeManager {
  private runtimes = new Map<string, ServerRuntime>();
  private readonly root: string;
  private readonly vault: VaultStore;
  private readonly bus: EventBus;
  private readonly maxOutputBytes: () => number;
  private readonly runtimeStateFile: string;
  private readonly manualDisconnected = new Set<string>();

  constructor(opts: {
    root: string;
    vault: VaultStore;
    bus: EventBus;
    maxOutputBytes?: () => number;
    initialServers?: ResolvedMcpServer[];
  }) {
    this.root = opts.root;
    this.vault = opts.vault;
    this.bus = opts.bus;
    this.maxOutputBytes = opts.maxOutputBytes ?? (() => 1_048_576);
    this.runtimeStateFile = path.join(this.root, ".devbridge", "mcp-runtime.json");
    if (existsSync(this.runtimeStateFile)) {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(this.runtimeStateFile, "utf8"));
      } catch (error) {
        throw new Error(`State manual disconnect MCP rusak di ${this.runtimeStateFile}; periksa atau hapus file tersebut secara manual sebelum startup.`, { cause: error });
      }
      if (!raw || typeof raw !== "object" || (raw as any).version !== 1 || !Array.isArray((raw as any).manualDisconnected)) {
        throw new Error(`Format state manual disconnect MCP tidak valid di ${this.runtimeStateFile}; startup dihentikan agar server yang diputus tidak tersambung ulang tanpa izin.`);
      }
      for (const name of (raw as any).manualDisconnected) {
        if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(name)) {
          throw new Error(`Nama server tidak valid pada state manual disconnect MCP: ${this.runtimeStateFile}`);
        }
        this.manualDisconnected.add(name);
      }
    }
    if (opts.initialServers) this.applyResolvedSync(opts.initialServers);
  }

  private async persistRuntimeState(): Promise<void> {
    await mkdir(path.dirname(this.runtimeStateFile), { recursive: true });
    await atomicWrite(this.runtimeStateFile, JSON.stringify({
      version: 1,
      manualDisconnected: [...this.manualDisconnected].sort(),
    }, null, 2));
  }

  private applyResolvedSync(list: ResolvedMcpServer[]): void {
    const nextNames = new Set(list.map((s) => s.name));
    for (const [name, rt] of this.runtimes) {
      if (!nextNames.has(name)) {
        void this.disconnectRuntime(rt);
        this.runtimes.delete(name);
      }
    }
    for (const spec of list) {
      const existing = this.runtimes.get(spec.name);
      if (!existing) {
        const manualDisconnected = this.manualDisconnected.has(spec.name);
        this.runtimes.set(spec.name, {
          spec,
          client: null,
          transport: null,
          childPid: null,
          effectiveTransport: null,
          status: manualDisconnected ? "disconnected" : initialStatus(spec),
          tools: [],
          toolsStale: true,
          lastError: null,
          stderr: new RingBuffer(16_384),
          lastConnectedAt: null,
          inFlightConnect: null,
          manualDisconnected,
        });
        continue;
      }
      const changed =
        existing.spec.trustHash !== spec.trustHash ||
        existing.spec.scope !== spec.scope ||
        existing.spec.enabled !== spec.enabled ||
        existing.spec.trusted !== spec.trusted;
      existing.spec = spec;
      if (changed) {
        void this.disconnectRuntime(existing);
        existing.tools = [];
        existing.toolsStale = true;
        existing.lastError = null;
        existing.manualDisconnected = this.manualDisconnected.has(spec.name);
        existing.status = existing.manualDisconnected ? "disconnected" : initialStatus(spec);
      }
    }
  }

  async updateServers(list: ResolvedMcpServer[]): Promise<void> {
    const prevToClose: Promise<void>[] = [];
    const nextNames = new Set(list.map((s) => s.name));
    for (const [name, rt] of this.runtimes) {
      if (!nextNames.has(name)) {
        prevToClose.push(this.disconnectRuntime(rt));
        this.runtimes.delete(name);
      }
    }
    for (const spec of list) {
      const existing = this.runtimes.get(spec.name);
      if (!existing) {
        const manualDisconnected = this.manualDisconnected.has(spec.name);
        this.runtimes.set(spec.name, {
          spec,
          client: null,
          transport: null,
          childPid: null,
          effectiveTransport: null,
          status: manualDisconnected ? "disconnected" : initialStatus(spec),
          tools: [],
          toolsStale: true,
          lastError: null,
          stderr: new RingBuffer(16_384),
          lastConnectedAt: null,
          inFlightConnect: null,
          manualDisconnected,
        });
        continue;
      }
      const changed =
        existing.spec.trustHash !== spec.trustHash ||
        existing.spec.scope !== spec.scope ||
        existing.spec.enabled !== spec.enabled ||
        existing.spec.trusted !== spec.trusted;
      existing.spec = spec;
      if (changed) {
        prevToClose.push(this.disconnectRuntime(existing));
        existing.tools = [];
        existing.toolsStale = true;
        existing.lastError = null;
        existing.manualDisconnected = this.manualDisconnected.has(spec.name);
        existing.status = existing.manualDisconnected ? "disconnected" : initialStatus(spec);
      }
    }
    await Promise.allSettled(prevToClose);
    this.bus.emitEvent({ type: "mcp.updated" });
  }

  hasAnyConfigured(): boolean {
    return this.runtimes.size > 0;
  }

  getServer(name: string): ResolvedMcpServer | null {
    return this.runtimes.get(name)?.spec ?? null;
  }

  listSnapshots(): McpServerSnapshot[] {
    return [...this.runtimes.values()]
      .sort((a, b) => {
        if (a.spec.scope !== b.spec.scope) return a.spec.scope === "global" ? -1 : 1;
        return a.spec.name.localeCompare(b.spec.name);
      })
      .map((rt) => ({
        name: rt.spec.name,
        scope: rt.spec.scope,
        transport: rt.spec.def.transport,
        override: rt.spec.override,
        trusted: rt.spec.trusted,
        enabled: rt.spec.enabled,
        status: rt.status,
        toolCount: rt.tools.length,
        lastError: rt.lastError,
        stderrTail: rt.stderr.text().slice(-2000),
        lastConnectedAt: rt.lastConnectedAt,
        effectiveTransport: rt.effectiveTransport,
        def: sanitizeMcpDefForView(rt.spec.def),
      }));
  }

  private assertUsable(rt: ServerRuntime): void {
    if (!rt.spec.enabled) {
      throw new ToolError("APPROVAL_DENIED", `Server MCP '${rt.spec.name}' sedang dinonaktifkan.`);
    }
    if (!rt.spec.trusted) {
      throw new ToolError("APPROVAL_DENIED", `Server MCP project '${rt.spec.name}' belum disetujui pemilik.`, {
        hint: "Buka UI lokal DevBridge (kartu MCP Eksternal) lalu klik 'Izinkan' untuk menyetujui server ini.",
      });
    }
    if (rt.manualDisconnected) {
      throw new ToolError("APPROVAL_DENIED", `Server MCP '${rt.spec.name}' sedang diputus oleh pemilik.`, {
        hint: "Buka UI lokal DevBridge (kartu MCP Eksternal) lalu klik 'Connect' untuk menyambungkan kembali.",
      });
    }
  }

  private buildStdioTransport(rt: ServerRuntime): { transport: Transport; getPid: () => number | null } {
    const def = rt.spec.def;
    if (def.transport !== "stdio") throw new Error("bukan transport stdio");
    const baseEnv = cleanEnv(process.env) as Record<string, string>;
    const extraEnv = resolveVaultRecord(def.env, this.vault, "env");
    const env: Record<string, string> = { ...baseEnv, ...extraEnv };
    const cwd = def.cwd ?? (rt.spec.scope === "project" ? this.root : os.homedir());
    const args = def.args ?? [];
    const resolvedCmd = process.platform === "win32" ? (resolveCommand(def.command, env.PATH ?? env.Path ?? "") ?? def.command) : def.command;

    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolvedCmd)) {
      const transport = new WindowsCmdStdioTransport({
        command: resolvedCmd,
        args,
        env,
        cwd,
        onStderr: (chunk) => rt.stderr.push(redactSecrets(chunk)),
      });
      return { transport, getPid: () => transport.pid };
    }

    const transport = new StdioClientTransport({
      command: resolvedCmd,
      args,
      env,
      cwd,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      rt.stderr.push(redactSecrets(chunk.toString("utf8")));
    });
    return { transport, getPid: () => transport.pid };
  }

  private buildHttpTransport(rt: ServerRuntime, mode: "http" | "sse"): Transport {
    const def = rt.spec.def;
    if (def.transport === "stdio") throw new Error("bukan transport http/sse");
    const headers = resolveVaultRecord(def.headers, this.vault, "header");
    const url = new URL(def.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ToolError("INVALID_ARGS", `Skema URL MCP tidak diizinkan: ${url.protocol}`);
    }
    if (mode === "http") {
      return new StreamableHTTPClientTransport(url, {
        requestInit: Object.keys(headers).length ? { headers } : undefined,
        redirectPolicy: "same-origin",
      });
    }
    // SSEClientTransport: pastikan header juga terkirim pada request GET pembuka stream SSE.
    const customFetch = Object.keys(headers).length
      ? (input: string | URL, init?: RequestInit) => {
          const merged = new Headers(init?.headers);
          for (const [k, v] of Object.entries(headers)) merged.set(k, v);
          return fetch(input, { ...init, headers: merged });
        }
      : undefined;
    return new SSEClientTransport(url, {
      requestInit: Object.keys(headers).length ? { headers } : undefined,
      eventSourceInit: customFetch ? { fetch: customFetch as any } : undefined,
      redirectPolicy: "same-origin",
    });
  }

  private async disconnectRuntime(rt: ServerRuntime): Promise<void> {
    const client = rt.client;
    const transport = rt.transport;
    const pid = rt.childPid;
    rt.client = null;
    rt.transport = null;
    rt.childPid = null;
    rt.effectiveTransport = null;
    try {
      if (client) await withTimeout(client.close(), 1_500, "close client");
      else if (transport) await withTimeout(transport.close(), 1_500, "close transport");
    } catch { /* lanjut fallback kill */ }
    if (pid) {
      await killPidTree(pid, 1_500);
    }
  }

  async ensureConnected(name: string, opts: { forceReconnect?: boolean } = {}): Promise<ServerRuntime> {
    const rt = this.runtimes.get(name);
    if (!rt) throw new ToolError("NOT_FOUND", `Server MCP tidak ditemukan: ${name}`);
    this.assertUsable(rt);

    if (opts.forceReconnect) {
      await this.disconnectRuntime(rt);
      rt.toolsStale = true;
    }
    if (rt.client && rt.status === "connected") return rt;
    if (rt.inFlightConnect) {
      await rt.inFlightConnect;
      return rt;
    }

    const connectTimeoutMs = Math.min(rt.spec.def.timeoutMs ?? 15_000, 30_000);
    rt.inFlightConnect = (async () => {
      rt.status = "connecting";
      rt.lastError = null;
      this.bus.emitEvent({ type: "mcp.updated", server: name });

      const attempt = async (mode: "stdio" | "http" | "sse") => {
        const client = new Client({ name: "devbridge-hub", version: "0.1.0" });
        let transport: Transport;
        let getPid: () => number | null = () => null;
        if (mode === "stdio") {
          const built = this.buildStdioTransport(rt);
          transport = built.transport;
          getPid = built.getPid;
        } else {
          transport = this.buildHttpTransport(rt, mode);
        }

        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          rt.toolsStale = true;
          this.bus.emitEvent({ type: "mcp.updated", server: name });
        });

        try {
          await withTimeout(client.connect(transport), connectTimeoutMs, `connect MCP '${name}'`);
        } catch (err) {
          const pid = getPid();
          try { await withTimeout(transport.close(), 800, "cleanup transport"); } catch { /* abaikan */ }
          if (pid) await killPidTree(pid, 1_000);
          throw err;
        }

        const pid = getPid();
        transport.onclose = () => {
          if (rt.client === client) {
            rt.client = null;
            rt.transport = null;
            rt.childPid = null;
            rt.effectiveTransport = null;
            if (rt.status === "connected") {
              rt.status = rt.manualDisconnected ? "disconnected" : initialStatus(rt.spec);
            }
            this.bus.emitEvent({ type: "mcp.updated", server: name });
          }
        };
        transport.onerror = (err) => {
          if (rt.client === client) {
            rt.lastError = redactSecrets(String(err?.message ?? err)).slice(0, 500);
          }
        };

        if (rt.manualDisconnected) {
          try { await withTimeout(client.close(), 800, "cancel connect"); } catch { /* abaikan */ }
          if (pid) await killPidTree(pid, 1_000);
          throw new ToolError("APPROVAL_DENIED", `Server MCP '${name}' sedang diputus oleh pemilik.`);
        }

        rt.client = client;
        rt.transport = transport;
        rt.childPid = pid;
        rt.effectiveTransport = mode;
        rt.status = "connected";
        rt.lastConnectedAt = new Date().toISOString();
        rt.toolsStale = true;
      };

      try {
        if (rt.spec.def.transport === "http") {
          try {
            await attempt("http");
          } catch (err) {
            if (rt.manualDisconnected) throw err;
            const shouldFallback =
              rt.spec.def.fallbackSse === true &&
              (err instanceof StreamableHTTPError || /\b(400|404|405|501)\b|EventSource|SSE/i.test(String((err as Error)?.message ?? err)));
            if (!shouldFallback) throw err;
            await attempt("sse");
          }
        } else {
          await attempt(rt.spec.def.transport);
        }
        if (rt.manualDisconnected) {
          await this.disconnectRuntime(rt);
          rt.tools = [];
          rt.toolsStale = true;
          rt.status = !rt.spec.enabled ? "disabled" : !rt.spec.trusted ? "untrusted" : "disconnected";
          return;
        }
        await this.refreshToolsInternal(rt);
      } catch (err) {
        if (rt.manualDisconnected) {
          await this.disconnectRuntime(rt);
          rt.tools = [];
          rt.toolsStale = true;
          rt.status = !rt.spec.enabled ? "disabled" : !rt.spec.trusted ? "untrusted" : "disconnected";
          throw err instanceof ToolError ? err : new ToolError("APPROVAL_DENIED", `Server MCP '${name}' sedang diputus oleh pemilik.`);
        }
        rt.status = "error";
        rt.lastError = redactSecrets(String((err as Error)?.message ?? err)).slice(0, 600);
        throw new ToolError("INTERNAL", `Gagal menghubungkan ke MCP '${name}': ${rt.lastError}`, {
          hint: rt.spec.def.transport === "stdio"
            ? "Periksa command/args/PATH dan stderr server di kartu MCP Eksternal."
            : "Periksa URL, jaringan, dan token vault di header pada kartu MCP Eksternal.",
        });
      } finally {
        rt.inFlightConnect = null;
        this.bus.emitEvent({ type: "mcp.updated", server: name });
      }
    })();

    await rt.inFlightConnect;
    return rt;
  }

  private async refreshToolsInternal(rt: ServerRuntime): Promise<ExternalToolEntry[]> {
    if (!rt.client) return rt.tools;
    const timeoutMs = Math.min(rt.spec.def.timeoutMs ?? 20_000, 30_000);
    const res = await withTimeout(rt.client.listTools(), timeoutMs, `listTools '${rt.spec.name}'`);
    rt.tools = (res.tools ?? []).map((t) => {
      const annotations = (t.annotations && typeof t.annotations === "object" ? t.annotations : {}) as Record<string, unknown>;
      return {
        qualifiedName: formatExternalToolName(rt.spec.name, t.name),
        server: rt.spec.name,
        tool: t.name,
        scope: rt.spec.scope,
        title: typeof t.title === "string" && t.title ? t.title : t.name,
        description: redactSecrets(String(t.description ?? "")),
        inputSchema: (t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} }) as Record<string, unknown>,
        readOnlyHint: annotations.readOnlyHint === true,
        annotations,
      };
    });
    rt.toolsStale = false;
    return rt.tools;
  }

  async listToolsForServer(name: string): Promise<ExternalToolEntry[]> {
    const rt = await this.ensureConnected(name);
    if (rt.toolsStale) {
      await this.refreshToolsInternal(rt);
      this.bus.emitEvent({ type: "mcp.updated", server: name });
    }
    return [...rt.tools];
  }

  async discoverTools(opts: { server?: string; query?: string; limit?: number } = {}): Promise<{
    tools: ExternalToolEntry[];
    errors: { server: string; error: string }[];
  }> {
    const targets = opts.server
      ? [opts.server]
      : [...this.runtimes.values()]
          .filter((rt) => rt.spec.enabled && rt.spec.trusted && !rt.manualDisconnected)
          .map((rt) => rt.spec.name);

    const all: ExternalToolEntry[] = [];
    const errors: { server: string; error: string }[] = [];
    await Promise.all(
      targets.map(async (serverName) => {
        try {
          const tools = await this.listToolsForServer(serverName);
          all.push(...tools);
        } catch (err) {
          errors.push({ server: serverName, error: redactSecrets(String((err as Error)?.message ?? err)).slice(0, 300) });
        }
      }),
    );

    const q = String(opts.query ?? "").toLowerCase();
    const filtered = all
      .filter((t) => !q
        || t.qualifiedName.toLowerCase().includes(q)
        || t.tool.toLowerCase().includes(q)
        || t.title.toLowerCase().includes(q)
        || t.description.toLowerCase().includes(q))
      .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName))
      .slice(0, opts.limit ?? 50);

    return { tools: filtered, errors };
  }

  async describeTool(qualifiedName: string): Promise<ExternalToolEntry | null> {
    const parsed = parseExternalToolName(qualifiedName);
    if (!parsed) return null;
    const tools = await this.listToolsForServer(parsed.server);
    return tools.find((t) => t.tool === parsed.tool) ?? null;
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown>, beforeCall?: () => void): Promise<{
    ok: boolean;
    isError: boolean;
    content: unknown;
    truncated?: boolean;
  }> {
    const rt = await this.ensureConnected(serverName);
    beforeCall?.();
    const timeoutMs = rt.spec.def.timeoutMs ?? 60_000;
    const res = await withTimeout(
      rt.client!.callTool({ name: toolName, arguments: args }),
      timeoutMs,
      `callTool '${serverName}:${toolName}'`,
    );
    const isError = res.isError === true;
    const payload = res.structuredContent !== undefined
      ? { content: res.content ?? [], structuredContent: res.structuredContent }
      : { content: res.content ?? [] };

    const safePayload = redactDeep(payload);
    const rawJson = JSON.stringify(safePayload);
    const maxBytes = this.maxOutputBytes();
    if (Buffer.byteLength(rawJson, "utf8") > maxBytes) {
      return {
        ok: !isError,
        isError,
        content: truncateRedacted(rawJson, maxBytes),
        truncated: true,
      };
    }
    return { ok: !isError, isError, content: safePayload };
  }

  async connect(name: string): Promise<McpServerSnapshot> {
    const rt = this.runtimes.get(name);
    if (!rt) throw new ToolError("NOT_FOUND", `Server MCP tidak ditemukan: ${name}`);
    const wasManuallyDisconnected = this.manualDisconnected.delete(name);
    try {
      await this.persistRuntimeState();
    } catch (error) {
      if (wasManuallyDisconnected) this.manualDisconnected.add(name);
      throw error;
    }
    rt.manualDisconnected = false;
    await this.ensureConnected(name);
    return this.listSnapshots().find((s) => s.name === rt.spec.name)!;
  }

  async disconnect(name: string): Promise<McpServerSnapshot> {
    const rt = this.runtimes.get(name);
    if (!rt) throw new ToolError("NOT_FOUND", `Server MCP tidak ditemukan: ${name}`);
    const wasManuallyDisconnected = this.manualDisconnected.has(name);
    this.manualDisconnected.add(name);
    try {
      await this.persistRuntimeState();
    } catch (error) {
      if (!wasManuallyDisconnected) this.manualDisconnected.delete(name);
      throw error;
    }
    rt.manualDisconnected = true;
    rt.tools = [];
    rt.toolsStale = true;
    rt.lastError = null;
    await this.disconnectRuntime(rt);
    rt.status = !rt.spec.enabled ? "disabled" : !rt.spec.trusted ? "untrusted" : "disconnected";
    this.bus.emitEvent({ type: "mcp.updated", server: name });
    return this.listSnapshots().find((s) => s.name === rt.spec.name)!;
  }

  async reconnect(name: string): Promise<McpServerSnapshot> {
    const rt = this.runtimes.get(name);
    if (!rt) throw new ToolError("NOT_FOUND", `Server MCP tidak ditemukan: ${name}`);
    const wasManuallyDisconnected = this.manualDisconnected.delete(name);
    try {
      await this.persistRuntimeState();
    } catch (error) {
      if (wasManuallyDisconnected) this.manualDisconnected.add(name);
      throw error;
    }
    rt.manualDisconnected = false;
    await this.ensureConnected(name, { forceReconnect: true });
    return this.listSnapshots().find((s) => s.name === rt.spec.name)!;
  }

  async closeAll(timeoutMs = 3_000): Promise<void> {
    const closing = [...this.runtimes.values()].map((rt) => this.disconnectRuntime(rt));
    await Promise.race([
      Promise.allSettled(closing),
      new Promise<void>((r) => {
        const t = setTimeout(r, timeoutMs);
        t.unref?.();
      }),
    ]);
  }
}
