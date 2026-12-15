#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

export const VERSION_MANIFESTS = [
  'package.json',
  'packages/rex-superagent-skill/package.json',
  'packages/rex-superagent-board/package.json',
  'packages/rex-superagent-ui-antigravity/package.json',
  'packages/rex-superagent-ui-antigravity/plugin.json',
  'packages/rex-superagent-ui-antigravity/sidecars/rex_board/package.json',
  'packages/rex-superagent-ui-opencode/package.json',
  'packages/rex-superagent-ui-dsh/package.json',
];

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const HELP = `Usage: node scripts/version.mjs <command> [options]

Manage the single unified SemVer across all packages and host plugin manifests.
Root package.json is the single source of truth.

Commands:
  check                               Verify all manifests match root package.json
  bump <patch|minor|major|X.Y.Z>      Synchronize a new version across all manifests
  tag [--push]                        Create annotated git tag v<version> for the current version

Options:
  --dry-run                           Preview changes or git commands without modifying files or tags
  --push                              (tag only) Push the newly created tag to origin
  --help, -h                          Show this help message

Examples:
  pnpm version:check
  pnpm version:bump patch
  pnpm version:bump 0.2.0 -- --dry-run
  pnpm version:tag
  pnpm version:tag -- --push
`;

function fail(message) {
  const error = new Error(message);
  error.expected = true;
  throw error;
}

export function isValidSemver(value) {
  return typeof value === 'string' && SEMVER_RE.test(value);
}

export function computeNextVersion(current, spec) {
  if (!isValidSemver(current)) fail(`Current root version is not valid SemVer: "${current}"`);
  if (!spec) fail('Missing version target: specify patch, minor, major, or an explicit X.Y.Z SemVer.');
  if (spec === 'patch' || spec === 'minor' || spec === 'major') {
    const [, majorRaw, minorRaw, patchRaw] = current.match(SEMVER_RE);
    const major = Number(majorRaw);
    const minor = Number(minorRaw);
    const patch = Number(patchRaw);
    if (spec === 'major') return `${major + 1}.0.0`;
    if (spec === 'minor') return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
  }
  const normalized = spec.startsWith('v') ? spec.slice(1) : spec;
  if (!isValidSemver(normalized)) {
    fail(`Invalid version "${spec}". Expected patch, minor, major, or SemVer (e.g. 0.2.0).`);
  }
  return normalized;
}

async function readManifest(relPath) {
  const absPath = path.join(REPO_ROOT, relPath);
  const raw = await readFile(absPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`Invalid JSON in ${relPath}: ${error.message}`);
  }
  return { relPath, absPath, raw, version: parsed?.version };
}

function replaceVersionInJson(raw, nextVersion) {
  const match = raw.match(/("version"\s*:\s*")([^"]+)(")/);
  if (!match) return null;
  return raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${nextVersion}$3`);
}

export async function checkVersions({ quiet = false } = {}) {
  const entries = await Promise.all(VERSION_MANIFESTS.map(readManifest));
  const root = entries[0];
  if (!isValidSemver(root.version)) {
    fail(`Root package.json has invalid SemVer version: ${JSON.stringify(root.version)}`);
  }
  const mismatches = entries.filter(entry => entry.version !== root.version);
  if (mismatches.length > 0) {
    const lines = mismatches.map(entry => `  - ${entry.relPath}: ${JSON.stringify(entry.version)} (expected ${JSON.stringify(root.version)})`);
    fail(`Version mismatch detected (root package.json is ${root.version}):\n${lines.join('\n')}\nRun \`pnpm version:bump ${root.version}\` or fix the manifests.`);
  }
  if (!quiet) {
    console.log(`[rex-version] OK: all ${entries.length} manifests are aligned at v${root.version}`);
  }
  return { version: root.version, count: entries.length };
}

export async function bumpVersions(spec, { dryRun = false } = {}) {
  const entries = await Promise.all(VERSION_MANIFESTS.map(readManifest));
  const current = entries[0].version;
  const next = computeNextVersion(current, spec);
  const changed = entries.filter(entry => entry.version !== next);
  if (changed.length === 0) {
    fail(`All ${entries.length} manifests are already at v${next}.`);
  }
  for (const entry of changed) {
    const updated = replaceVersionInJson(entry.raw, next);
    if (updated === null) fail(`Could not locate top-level "version" field in ${entry.relPath}`);
    const prefix = dryRun ? '[rex-version][dry-run]' : '[rex-version]';
    console.log(`${prefix} ${entry.relPath}: ${entry.version} -> ${next}`);
    if (!dryRun) {
      await writeFile(entry.absPath, updated, 'utf8');
    }
  }
  if (dryRun) {
    console.log(`[rex-version][dry-run] Planned bump: v${current} -> v${next} (${changed.length} files). No files modified.`);
  } else {
    console.log(`[rex-version] Bumped ${changed.length} manifests to v${next}.`);
    console.log('[rex-version] Next steps:');
    console.log('  1. pnpm build && pnpm typecheck && pnpm test');
    console.log('  2. Re-deploy host plugins if needed: node ./scripts/install.mjs --only=ui --force');
    console.log(`  3. git add -A && git commit -m "release: v${next}"`);
    console.log('  4. pnpm version:tag -- --push  (and push branch: git push origin main)');
  }
  return { previous: current, version: next, updated: changed.map(e => e.relPath) };
}

async function runGit(args) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, { cwd: REPO_ROOT });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message;
    fail(`git ${args.join(' ')} failed: ${detail}`);
  }
}

export async function createReleaseTag({ push = false, dryRun = false } = {}) {
  const { version } = await checkVersions({ quiet: true });
  const tagName = `v${version}`;

  const status = await runGit(['status', '--porcelain']);
  if (status.stdout) {
    fail(`Working tree is not clean. Commit or stash changes before tagging ${tagName}:\n${status.stdout}`);
  }

  const existing = await runGit(['tag', '--list', tagName]);
  if (existing.stdout === tagName) {
    fail(`Git tag ${tagName} already exists.`);
  }

  if (dryRun) {
    console.log(`[rex-version][dry-run] Would run: git tag -a ${tagName} -m "Release ${tagName}"`);
    if (push) console.log(`[rex-version][dry-run] Would run: git push origin ${tagName}`);
    return { tag: tagName, pushed: false, dryRun: true };
  }

  await runGit(['tag', '-a', tagName, '-m', `Release ${tagName}`]);
  console.log(`[rex-version] Created annotated tag ${tagName}`);

  if (push) {
    await runGit(['push', 'origin', tagName]);
    console.log(`[rex-version] Pushed tag ${tagName} to origin`);
  } else {
    console.log(`[rex-version] Push with: git push origin main --follow-tags (or git push origin ${tagName})`);
  }
  return { tag: tagName, pushed: push, dryRun: false };
}

async function main() {
  const args = process.argv.slice(2).filter(arg => arg !== '--');
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }
  const dryRun = args.includes('--dry-run');
  const push = args.includes('--push');
  const positional = args.filter(arg => !arg.startsWith('-'));
  const unknownFlags = args.filter(arg => arg.startsWith('-') && !['--dry-run', '--push'].includes(arg));
  if (unknownFlags.length > 0) {
    fail(`Unknown option(s): ${unknownFlags.join(', ')}\nRun with --help to see usage.`);
  }

  const [command, spec] = positional;
  if (command === 'check') {
    await checkVersions();
    return;
  }
  if (command === 'bump') {
    if (push) fail('--push is only valid with the `tag` command.');
    await bumpVersions(spec, { dryRun });
    return;
  }
  if (command === 'tag') {
    await createReleaseTag({ push, dryRun });
    return;
  }
  fail(`Unknown command: ${command}\nRun with --help to see usage.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[rex-version] ${error.expected ? error.message : error.stack || error.message}`);
    process.exitCode = 1;
  });
}
