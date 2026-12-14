#!/usr/bin/env node
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDECAR_DIR, UI_ROOT, syncVendor } from './sync-vendor.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(SCRIPT_DIR, '../src/main.ts');
const OUTPUT = path.join(SIDECAR_DIR, 'main.mjs');

// No bundling on purpose: every import (`node:*`, the dynamic `./backend.mjs` fallback,
// `@bigmogician/rex-superagent-board/backend`, and the host-provided `sidecar_sdk`) must survive
// exactly as written, including the top-level await. esbuild rejects `external` without `bundle`,
// so `bundle: false` is what keeps those specifiers verbatim.

const quietArg = process.argv.includes('--quiet');

export async function compileSidecar({ quiet = quietArg } = {}) {
  const esbuild = await import('esbuild');
  await mkdir(SIDECAR_DIR, { recursive: true });
  await esbuild.build({
    entryPoints: [ENTRY],
    outfile: OUTPUT,
    bundle: false,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: quiet ? 'silent' : 'info',
  });
  const info = await stat(OUTPUT);
  if (!quiet) console.log(`[build] ${path.relative(UI_ROOT, OUTPUT)} (${info.size} bytes)`);
  return { output: OUTPUT, bytes: info.size };
}

export async function runBuild({ quiet = quietArg } = {}) {
  const vendor = await syncVendor({ quiet });
  const sidecar = await compileSidecar({ quiet });
  return { vendor, ...sidecar };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await runBuild().catch(error => {
    console.error(`[build] ${error?.message || error}`);
    process.exitCode = 1;
  });
}
