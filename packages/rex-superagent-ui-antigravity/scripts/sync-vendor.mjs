#!/usr/bin/env node
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncVendor as syncBoardVendor } from '@bigmogician/rex-superagent-board/sync-vendor';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const UI_ROOT = path.resolve(SCRIPT_DIR, '..');
export const SIDECAR_DIR = path.join(UI_ROOT, 'sidecars/rex_board');
export const VENDOR_DIR = path.join(SIDECAR_DIR, 'web/vendor');
export const BOARD_ROOT = path.dirname(require.resolve('@bigmogician/rex-superagent-board/package.json'));

export async function syncVendor({ quiet = false } = {}) {
  const vendorCopied = await syncBoardVendor({ quiet: true });
  const webTarget = path.join(SIDECAR_DIR, 'web');
  await rm(webTarget, { recursive: true, force: true });
  await mkdir(webTarget, { recursive: true });
  await cp(path.join(BOARD_ROOT, 'web'), webTarget, { recursive: true });
  await cp(path.join(BOARD_ROOT, 'src/backend.mjs'), path.join(SIDECAR_DIR, 'backend.mjs'));
  await cp(path.join(BOARD_ROOT, 'src/rex_rpc.mjs'), path.join(SIDECAR_DIR, 'rex_rpc.mjs'));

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
