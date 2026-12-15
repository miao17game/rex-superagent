#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { BOARD_ROOT, syncVendor } from './sync-vendor.mjs';

const require = createRequire(import.meta.url);
const execute = promisify(execFile);

function preserveBrowserSourceFormatting(source) {
  return source
    .replace(/^([ \t]+)const I18N = \{[\s\S]*?\n\1\};/m, (catalog, indent) =>
      catalog.split('\n').map(line => line.slice(indent.length)).join('\n'))
    .replace(/\bparams\.get\("hostLocale"\)/g, "params.get('hostLocale')");
}

export async function buildBoard({ quiet = false } = {}) {
  const pkg = JSON.parse(await readFile(path.join(BOARD_ROOT, 'package.json'), 'utf8'));
  const boardVersion = typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  await build({
    absWorkingDir: BOARD_ROOT,
    entryPoints: ['src/rex_rpc.ts', 'src/backend.ts'],
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outExtension: { '.js': '.mjs' },
    outdir: 'dist',
    bundle: true,
    packages: 'external',
    define: {
      __REX_BOARD_VERSION__: JSON.stringify(boardVersion),
    },
    plugins: [{
      name: 'board-rpc-runtime-extension',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/rex_rpc\.js$/ }, () => ({ path: './rex_rpc.mjs', external: true }));
      },
    }],
  });
  const browser = await build({
    absWorkingDir: BOARD_ROOT,
    entryPoints: ['src/web/app.ts'],
    outfile: 'web/app.js',
    write: false,
    tsconfig: 'tsconfig.web.json',
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    minify: false,
  });
  const [app] = browser.outputFiles;
  await writeFile(app.path, preserveBrowserSourceFormatting(app.text));
  await execute(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: BOARD_ROOT });
  await syncVendor({ quiet });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildBoard({ quiet: process.argv.includes('--quiet') }).catch(error => {
    console.error(`[build-board] ${error.stdout?.trim() || error.stderr?.trim() || error.message}`);
    process.exitCode = 1;
  });
}
