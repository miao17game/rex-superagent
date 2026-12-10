#!/usr/bin/env node
import { copyFile, mkdir, rename, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const BOARD_ROOT = path.resolve(SCRIPT_DIR, '..');
export const VENDOR_DIR = path.join(BOARD_ROOT, 'web/vendor');
export const GHOSTTY_FILES = ['ghostty-web.umd.cjs', 'ghostty-vt.wasm'];

export function resolveGhosttyDist() {
  try {
    return path.join(path.dirname(require.resolve('ghostty-web/package.json')), 'dist');
  } catch (error) {
    if (error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && error?.code !== 'MODULE_NOT_FOUND') throw error;
  }
  try {
    return path.dirname(require.resolve('ghostty-web'));
  } catch {
    throw new Error('Cannot locate ghostty-web: please run `pnpm install` at the repository root first.');
  }
}

export async function syncVendor({ quiet = false, targetDir = VENDOR_DIR } = {}) {
  const dist = resolveGhosttyDist();
  await mkdir(targetDir, { recursive: true });
  const copied = [];
  for (const file of GHOSTTY_FILES) {
    const source = path.join(dist, file);
    const target = path.join(targetDir, file);
    const tmpTarget = path.join(targetDir, `.${file}.${process.pid}.tmp`);
    await copyFile(source, tmpTarget);
    await rename(tmpTarget, target);
    const info = await stat(target);
    copied.push({ source, target, bytes: info.size });
  }
  if (!quiet) {
    for (const item of copied) {
      console.log(`[sync-vendor] ${path.relative(BOARD_ROOT, item.target)} (${item.bytes} bytes)`);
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
