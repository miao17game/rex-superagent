#!/usr/bin/env node
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { syncVendor, UI_ROOT } from './sync-vendor.mjs';

export async function runBuild({ quiet = false } = {}) {
  await syncVendor({ quiet });
  await rm(path.join(UI_ROOT, 'dist'), { recursive: true, force: true });

  const options = { absWorkingDir: UI_ROOT, logLevel: quiet ? 'silent' : 'info' };
  await build({
    ...options,
    entryPoints: ['src/index.ts', 'src/board-server.ts', 'src/host-integration.ts'],
    outdir: 'dist',
    platform: 'node',
    format: 'esm',
    target: 'node20',
  });
  await build({
    ...options,
    entryPoints: ['src/client.ts'],
    outfile: 'dist/client.js',
    tsconfig: 'tsconfig.client.json',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runBuild({ quiet: process.argv.includes('--quiet') }).catch((error) => {
    console.error(`[rex-ui-dsh] build failed: ${error?.stack || error}`);
    process.exitCode = 1;
  });
}
