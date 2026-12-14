import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { round, type Metrics } from './stats.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

export function measureFrontend(tmpDir: string, skipBuild: boolean): Record<string, Metrics> {
  const outDir = skipBuild ? join(REPO_ROOT, 'dist') : join(tmpDir, 'dist');
  const scenarios: Record<string, Metrics> = {};

  if (!skipBuild) {
    const viteBin = join(REPO_ROOT, 'node_modules', '.bin', 'vite');
    const start = performance.now();
    execFileSync(viteBin, ['build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'silent'], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    scenarios['frontend.build'] = { build_ms: round(performance.now() - start) };
  }

  let files: string[];
  try {
    files = walkFiles(outDir);
  } catch {
    return scenarios;
  }

  let totalRaw = 0;
  let totalGzip = 0;
  let totalBrotli = 0;
  let jsRaw = 0;
  let jsGzip = 0;
  let jsBrotli = 0;
  let entryRaw = 0;
  let entryGzip = 0;
  let entryBrotli = 0;
  let cssRaw = 0;
  let cssGzip = 0;
  let cssBrotli = 0;

  for (const file of files) {
    const buf = readFileSync(file);
    const raw = buf.byteLength;
    const gz = gzipSync(buf, { level: 9 }).byteLength;
    const br = brotliCompressSync(buf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    }).byteLength;

    totalRaw += raw;
    totalGzip += gz;
    totalBrotli += br;

    const ext = extname(file).toLowerCase();
    if (ext === '.js' || ext === '.mjs') {
      jsRaw += raw;
      jsGzip += gz;
      jsBrotli += br;
      if (/\/index-[^/]+\.js$/.test(file)) {
        entryRaw += raw;
        entryGzip += gz;
        entryBrotli += br;
      }
    } else if (ext === '.css') {
      cssRaw += raw;
      cssGzip += gz;
      cssBrotli += br;
    }
  }

  scenarios['frontend.bundleTotal'] = {
    raw_bytes: totalRaw,
    gzip_bytes: totalGzip,
    brotli_bytes: totalBrotli,
    file_count: files.length,
  };
  scenarios['frontend.bundleJs'] = {
    raw_bytes: jsRaw,
    gzip_bytes: jsGzip,
    brotli_bytes: jsBrotli,
    entry_raw_bytes: entryRaw,
    entry_gzip_bytes: entryGzip,
    entry_brotli_bytes: entryBrotli,
  };
  scenarios['frontend.bundleCss'] = {
    raw_bytes: cssRaw,
    gzip_bytes: cssGzip,
    brotli_bytes: cssBrotli,
  };

  return scenarios;
}
