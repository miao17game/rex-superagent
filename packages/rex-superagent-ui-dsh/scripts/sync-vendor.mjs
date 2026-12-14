#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBoard } from '../../rex-superagent-board/scripts/build.mjs';
import { syncVendor as syncBoardVendor } from '../../rex-superagent-board/scripts/sync-vendor.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const UI_ROOT = path.resolve(SCRIPT_DIR, '..');
export const VENDOR_ROOT = path.join(UI_ROOT, 'vendor');
export const WEB_TARGET = path.join(VENDOR_ROOT, 'web');
export const BOARD_ROOT = path.resolve(UI_ROOT, '../rex-superagent-board');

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
  await rm(VENDOR_ROOT, { recursive: true, force: true });
  await mkdir(WEB_TARGET, { recursive: true });
  await cp(path.join(BOARD_ROOT, 'web'), WEB_TARGET, { recursive: true });
  for (const filename of BOARD_ARTIFACTS) {
    await cp(path.join(BOARD_ROOT, 'dist', filename), path.join(VENDOR_ROOT, filename));
  }

  const copied = await syncBoardVendor({ quiet: true, targetDir: path.join(WEB_TARGET, 'vendor') });
  if (!quiet) {
    for (const { target, bytes } of copied) {
      console.log(`[sync-vendor] ${path.relative(UI_ROOT, target)} (${bytes} bytes)`);
    }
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
