#!/usr/bin/env node
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncVendor as syncBoardVendor } from '../../rex-superagent-board/scripts/sync-vendor.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const UI_ROOT = path.resolve(SCRIPT_DIR, '..');
export const VENDOR_ROOT = path.join(UI_ROOT, 'vendor');
export const WEB_TARGET = path.join(VENDOR_ROOT, 'web');
export const BOARD_ROOT = path.resolve(UI_ROOT, '../rex-superagent-board');

export async function syncVendor({ quiet = false } = {}) {
  const vendorCopied = await syncBoardVendor({ quiet: true });
  await rm(VENDOR_ROOT, { recursive: true, force: true });
  await mkdir(WEB_TARGET, { recursive: true });
  await cp(path.join(BOARD_ROOT, 'web'), WEB_TARGET, { recursive: true });
  await cp(path.join(BOARD_ROOT, 'src/backend.mjs'), path.join(VENDOR_ROOT, 'backend.mjs'));
  await cp(path.join(BOARD_ROOT, 'src/rex_rpc.mjs'), path.join(VENDOR_ROOT, 'rex_rpc.mjs'));

  const copied = [];
  for (const item of vendorCopied) {
    const target = path.join(WEB_TARGET, 'vendor', path.basename(item.target));
    const info = await stat(target);
    copied.push({ source: item.source, target, bytes: info.size });
    if (!quiet) {
      console.log(`[sync-vendor] ${path.relative(UI_ROOT, target)} (${info.size} bytes)`);
    }
  }
  if (!quiet) {
    console.log(`[sync-vendor] ${path.relative(UI_ROOT, VENDOR_ROOT)} refreshed`);
  }
  return copied;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const quiet = process.argv.includes('--quiet');
  await syncVendor({ quiet }).catch((error) => {
    console.error(`[sync-vendor] ${error.message}`);
    process.exitCode = 1;
  });
}
