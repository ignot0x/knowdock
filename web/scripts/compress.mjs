// Vorkomprimiert dist/ (brotli + gzip) für die Auslieferung durch den Rust-Server.
import { readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { brotliCompressSync, gzipSync, constants } from 'node:zlib';

const root = new URL('../dist/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const exts = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest', '.txt', '.mjs']);
let saved = 0;
async function walk(dir) {
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    if ((await stat(p)).isDirectory()) { await walk(p); continue; }
    if (!exts.has(extname(p))) continue;
    const buf = await readFile(p);
    if (buf.length < 512) continue;
    const br = brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: buf.length } });
    const gz = gzipSync(buf, { level: 9 });
    await writeFile(p + '.br', br);
    await writeFile(p + '.gz', gz);
    saved += buf.length - br.length;
  }
}
await walk(root);
console.log(`compress: ${(saved / 1024).toFixed(1)} KiB gespart (brotli)`);
