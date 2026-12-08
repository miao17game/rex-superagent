#!/usr/bin/env node
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const UI_ROOT = path.resolve(SCRIPT_DIR, '..');
export const VENDOR_DIR = path.join(UI_ROOT, 'sidecars/rex_board/web/vendor');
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
    throw new Error('无法定位 ghostty-web：请先在仓库根目录执行 pnpm install。');
  }
}

export async function syncVendor({ quiet = false } = {}) {
  const dist = resolveGhosttyDist();
  await mkdir(VENDOR_DIR, { recursive: true });
  const copied = [];
  for (const file of GHOSTTY_FILES) {
    const source = path.join(dist, file);
    const target = path.join(VENDOR_DIR, file);
    await copyFile(source, target);
    const info = await stat(target);
    copied.push({ source, target, bytes: info.size });
  }
  if (!quiet) {
    for (const item of copied) {
      console.log(`[sync-vendor] ${path.relative(UI_ROOT, item.target)} (${item.bytes} bytes)`);
    }
  }
  return copied;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await syncVendor().catch(error => {
    console.error(`[sync-vendor] ${error.message}`);
    process.exitCode = 1;
  });
}
