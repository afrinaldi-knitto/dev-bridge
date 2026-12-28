// Self-check plugin Perplexity: baca central directory zip + panggil probe endpoint MCP.
import { readFile } from "node:fs/promises";

const zipPath = process.argv[2] ?? "dist/perplexity/devbridge-perplexity.zip";
const probeUrl = process.argv[3];

const buf = await readFile(zipPath);
const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
if (eocd < 0) throw new Error("EOCD tidak ditemukan: zip rusak");
const count = buf.readUInt16LE(eocd + 10);
let off = buf.readUInt32LE(eocd + 16);
const names = [];
for (let i = 0; i < count; i++) {
  const nl = buf.readUInt16LE(off + 28);
  const el = buf.readUInt16LE(off + 30);
  const cl = buf.readUInt16LE(off + 32);
  const size = buf.readUInt32LE(off + 24);
  const crc = buf.readUInt32LE(off + 16);
  names.push({ name: buf.toString("utf8", off + 46, off + 46 + nl), size, crc });
  off += 46 + nl + el + cl;
}
console.log(`zip: ${zipPath} (${buf.length} bytes, ${count} entri)`);
for (const n of names) console.log(`  ${n.name} — ${n.size}B crc=${n.crc.toString(16)}`);
for (const required of ["plugin.json", "mcp.json", "skills/devbridge/SKILL.md"]) {
  if (!names.some((n) => n.name === required)) throw new Error(`entri wajib hilang: ${required}`);
}
console.log("OK: struktur wajib lengkap");

if (probeUrl) {
  const res = await fetch(probeUrl, { headers: { accept: "application/json" } });
  const body = await res.text();
  console.log(`probe ${probeUrl} -> ${res.status}`);
  console.log(`  ${body.slice(0, 300)}`);
  if (res.status !== 200) process.exitCode = 1;
}
