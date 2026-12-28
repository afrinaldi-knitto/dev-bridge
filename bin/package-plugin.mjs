#!/usr/bin/env node
// Bungkus endpoint MCP DevBridge jadi plugin Perplexity (.zip): plugin.json + mcp.json + skills/.
// Pakai: node bin/package-plugin.mjs --url https://<tunnel>/mcp [--token <TOKEN>] [--out dist/perplexity]
// Token sengaja opsional: Perplexity menolak server MCP yang memakai header tetap, jadi
// prefer OAuth (type streamable-http + auth oauth) atau secret-path /mcp/<token>.
import { mkdir, rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";

const PLUGIN_NAME = "devbridge";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    out[key] = next && !next.startsWith("--") ? (i++, next) : true;
  }
  return out;
}

/** Zip minimal (deflate) — tanpa dependensi baru. */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date (1980-01-01)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(body.length > 0 ? 0 : 0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0o644 << 16, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export async function buildPlugin({ url, token, outDir }) {
  let mcpUrl;
  try {
    mcpUrl = new URL(url);
  } catch {
    throw new Error(`--url tidak valid: ${url}`);
  }
  if (mcpUrl.protocol !== "https:") throw new Error("Perplexity hanya menerima URL https:// untuk server MCP.");
  if (!mcpUrl.pathname.endsWith("/mcp")) throw new Error("Endpoint harus berakhir dengan /mcp (mis. https://x.trycloudflare.com/mcp).");
  mcpUrl.search = "";
  const finalUrl = token ? `${mcpUrl.origin}${mcpUrl.pathname}/${token}` : mcpUrl.toString();
  const auth = token ? "none" : "oauth";

  const pluginJson = {
    name: PLUGIN_NAME,
    description: "DevBridge: workbench MCP lokal (file, task, git, workplan) lewat Cloudflare Tunnel.",
  };
  const mcpJson = {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: {
      [PLUGIN_NAME]: { type: "streamable-http", url: finalUrl, auth },
    },
  };
  const skillMd = `---
name: devbridge
when: bekerja dengan repo di mesin lokal pemilik lewat DevBridge (orientasi project, edit, verifikasi)
description: Orientasi project dan aturan kerja DevBridge sebelum menyentuh kode.
---
DevBridge mengeksekusi di mesin lokal pemilik. Sebelum mengedit:

1. Panggil \`get_project_info\` untuk orientasi (file, scripts, git, workplan, aturan AGENTS.md).
2. Ikuti prinsip Ponytail: reuse dulu, diff terkecil yang lengkap, jangan potong validasi/keamanan/test.
3. Panggil \`impact_analysis\` sebelum mengubah simbol/konfigurasi.
4. Verifikasi dengan \`verify_project\` (quick saat iterasi, full sebelum selesai); jangan mengklaim hasil tanpa bukti exit code.
5. Hormati file lock dan workplan aktif; gunakan \`begin_task\`/\`end_task\` untuk pekerjaan multi-langkah.
6. Jangan pernah menaruh token, secret, atau isi \`~/.devbridge/\` ke dalam jawaban.

Catatan Perplexity: \`run_shell\`/\`run_command\` berjalan dengan hak user OS — minta konfirmasi pemilik sebelum perintah yang mengubah mesin.
`;

  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, "skills", "devbridge"), { recursive: true });
  await writeFile(path.join(outDir, "plugin.json"), JSON.stringify(pluginJson, null, 2) + "\n");
  await writeFile(path.join(outDir, "mcp.json"), JSON.stringify(mcpJson, null, 2) + "\n");
  await writeFile(path.join(outDir, "skills", "devbridge", "SKILL.md"), skillMd);

  const files = ["plugin.json", "mcp.json", "skills/devbridge/SKILL.md"];
  const entries = [];
  for (const rel of files) entries.push({ name: rel, data: await readFile(path.join(outDir, rel)) });
  const zipPath = path.join(outDir, `${PLUGIN_NAME}-perplexity.zip`);
  await writeFile(zipPath, makeZip(entries));
  return { zipPath, mcpUrl: finalUrl, auth, files, url: mcpUrl.toString() };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = parseArgs(process.argv.slice(2));
  const url = typeof args.url === "string" ? args.url : "";
  const token = typeof args.token === "string" ? args.token : "";
  if (!url) {
    console.error("Pakai: node bin/package-plugin.mjs --url https://<tunnel>/mcp [--token <TOKEN>] [--out dist/perplexity]");
    process.exit(1);
  }
  const outDir = path.resolve(typeof args.out === "string" ? args.out : "dist/perplexity");
  buildPlugin({ url, token, outDir })
    .then((r) => {
      console.log("Plugin Perplexity dibuat:");
      console.log(`  Zip        : ${r.zipPath}`);
      console.log(`  MCP URL    : ${r.mcpUrl}`);
      console.log(`  Auth       : ${r.auth}`);
      console.log(`  Isi        : ${r.files.join(", ")}`);
    })
    .catch((e) => {
      console.error(`[package-plugin] ${e?.message ?? e}`);
      process.exit(1);
    });
}
