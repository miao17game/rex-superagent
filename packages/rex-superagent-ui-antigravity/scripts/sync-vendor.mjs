#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBoard } from '@bigmogician/rex-superagent-board/build';
import { syncVendor as syncBoardVendor } from '@bigmogician/rex-superagent-board/sync-vendor';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const UI_ROOT = path.resolve(SCRIPT_DIR, '..');
export const SIDECAR_DIR = path.join(UI_ROOT, 'sidecars/rex_board');
export const VENDOR_DIR = path.join(SIDECAR_DIR, 'web/vendor');
export const BOARD_ROOT = path.dirname(require.resolve('@bigmogician/rex-superagent-board/package.json'));

const BOARD_ARTIFACTS = ['backend.mjs', 'rex_rpc.mjs'];

async function ensureBoardArtifacts() {
  const ready = existsSync(path.join(BOARD_ROOT, 'web/app.js'))
    && BOARD_ARTIFACTS.every(name => existsSync(path.join(BOARD_ROOT, 'dist', name)));
  if (!ready) {
    await buildBoard({ quiet: true });
  }
}

export async function syncVendor({ quiet = false } = {}) {
  await ensureBoardArtifacts();
  const vendorCopied = await syncBoardVendor({ quiet: true });
  const webTarget = path.join(SIDECAR_DIR, 'web');
  await rm(webTarget, { recursive: true, force: true });
  await mkdir(webTarget, { recursive: true });
  await cp(path.join(BOARD_ROOT, 'web'), webTarget, { recursive: true });
  for (const name of BOARD_ARTIFACTS) {
    const source = path.join(BOARD_ROOT, 'dist', name);
    await cp(source, path.join(SIDECAR_DIR, name));
    if (!quiet) {
      console.log(`[sync-vendor] ${path.relative(UI_ROOT, source)} -> ${path.relative(UI_ROOT, path.join(SIDECAR_DIR, name))}`);
    }
  }

  const copied = [];
  for (const item of vendorCopied) {
    const target = path.join(VENDOR_DIR, path.basename(item.target));
    const info = await stat(target);
    copied.push({ source: item.source, target, bytes: info.size });
    if (!quiet) {
      console.log(`[sync-vendor] ${path.relative(UI_ROOT, target)} (${info.size} bytes)`);
    }
  }
  return copied;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const quiet = process.argv.includes('--quiet');
  await syncVendor({ quiet }).catch(error => {
    console.error(`[sync-vendor] ${error.message}`);
    process.exitCode = 1;
  });
}
