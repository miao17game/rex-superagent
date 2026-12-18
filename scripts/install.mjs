#!/usr/bin/env node
import { chmod, cp, lstat, mkdir, readdir, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkVersions } from './version.mjs';
import { buildBoard } from '../packages/rex-superagent-board/scripts/build.mjs';
import { runBuild as buildAntigravityPlugin } from '../packages/rex-superagent-ui-antigravity/scripts/build.mjs';
import { runBuild as buildDshPlugin } from '../packages/rex-superagent-ui-dsh/scripts/build.mjs';
import { runBuild as buildOpenCodePlugin } from '../packages/rex-superagent-ui-opencode/scripts/build.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SKILL_SOURCE = path.join(REPO_ROOT, 'packages/rex-superagent-skill');
const UI_SOURCE = path.join(REPO_ROOT, 'packages/rex-superagent-ui-antigravity');
const OPENCODE_UI_SOURCE = path.join(REPO_ROOT, 'packages/rex-superagent-ui-opencode');
const DSH_UI_SOURCE = path.join(REPO_ROOT, 'packages/rex-superagent-ui-dsh');
const execFileAsync = promisify(execFile);
const SKILL_NAME = 'rex-superagent';
const UI_NAME = 'rex-superagent-ui';
const UI_ENTRIES = ['plugin.json', 'assets', 'rules', 'sidecars'];
const OPENCODE_UI_DIST_ENTRIES = ['server.js', 'rpc.js', 'plugin.toml', 'init.js'];
const COPY_EXCLUDES = new Set(['node_modules', 'tests', '.tmp', '.temp', '.git', '.DS_Store', 'package-lock.json']);

const HELP = `Usage: node scripts/install.mjs [options]

Install the rex-superagent skill and host UI plugins (Antigravity / OpenCode) locally (copy mode by default).
DeepSeek Harness (DSH) Desktop manages its own profile: the installer only prepares the DSH plugin assets;
add packages/rex-superagent-ui-dsh through DSH Desktop > Plugins > Add plugin.

Default Paths:
  Skill:              ~/.agents/skills/rex-superagent
  Antigravity plugin: ~/.gemini/config/plugins/rex-superagent-ui
  OpenCode plugin:    ~/.config/opencode/plugins/rex-superagent-ui
  DSH plugin:         prepared in place; install packages/rex-superagent-ui-dsh via DSH Plugins > Add plugin
  Agent config:       ~/.rex-superagent/agents.json (overridable via REX_SUPERAGENT_CONFIG)

Options:
  --link                       Dev symlink mode: build/sync assets, then symlink to workspace packages
  --force                      Replace existing skill/plugin targets (never resets user agent config)
  --config-path=<path>         Custom agent config path (takes precedence over REX_SUPERAGENT_CONFIG)
  --reset-config               Reset agent config to default template (only applies when installing skill)
  --uninstall                  Remove installed skill and/or UI plugin directories or symlinks
  --only=skill                 Operate only on the skill
  --only=ui                    Operate only on UI plugins (filtered by --host)
  --host=antigravity|opencode|dsh|all
                               Select UI host(s) to install or uninstall (default: all)
  --skills-dir=<path>          Custom parent directory for skill (default: ~/.agents/skills)
  --plugin-dir=<path>          Custom parent directory for Antigravity plugin (default: ~/.gemini/config/plugins)
  --opencode-plugin-dir=<path> Custom parent directory for OpenCode plugin (default: ~/.config/opencode/plugins)
  --dry-run                    Print planned operations without modifying disk
  --help, -h                   Show this help message

Examples:
  node scripts/install.mjs                          # Copy-install skill + Antigravity + OpenCode; prepare DSH assets
  node scripts/install.mjs --link                   # Symlink install for local development
  node scripts/install.mjs --only=ui --host=opencode --force
  node scripts/install.mjs --dry-run                # Preview planned operations
  node scripts/install.mjs --uninstall              # Uninstall skill and both host plugins
  node scripts/install.mjs --skills-dir=/tmp/s --plugin-dir=/tmp/p
`;

function fail(message) {
  const error = new Error(message);
  error.expected = true;
  throw error;
}

function expandHome(value) {
  if (value === '~') return os.homedir();
  return value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
}

function parseArgs(argv) {
  const options = {
    mode: 'copy',
    force: false,
    uninstall: false,
    dryRun: false,
    only: null,
    host: 'all',
    skillsDir: path.join(os.homedir(), '.agents/skills'),
    pluginDir: path.join(os.homedir(), '.gemini/config/plugins'),
    opencodePluginDir: path.join(os.homedir(), '.config/opencode/plugins'),
    configPath: path.resolve(expandHome(process.env.REX_SUPERAGENT_CONFIG || '~/.rex-superagent/agents.json')),
    resetConfig: false,
    help: false,
  };
  const readValue = (argument, index, prefix) => {
    if (argument.startsWith(`${prefix}=`)) return { value: argument.slice(prefix.length + 1), index };
    if (argument === prefix) {
      if (index + 1 >= argv.length) fail(`${prefix} is missing a path value`);
      return { value: argv[index + 1], index: index + 1 };
    }
    return null;
  };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--') continue;
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--link') options.mode = 'link';
    else if (argument === '--force') options.force = true;
    else if (argument === '--reset-config') options.resetConfig = true;
    else if (argument === '--uninstall') options.uninstall = true;
    else if (argument === '--dry-run') options.dryRun = true;
    else if (argument.startsWith('--only=') || argument === '--only') {
      const parsed = readValue(argument, index, '--only');
      index = parsed.index;
      if (!['skill', 'ui'].includes(parsed.value)) fail('--only only accepts "skill" or "ui"');
      options.only = parsed.value;
    } else if (argument.startsWith('--host=') || argument === '--host') {
      const parsed = readValue(argument, index, '--host');
      index = parsed.index;
      if (!['antigravity', 'opencode', 'dsh', 'all'].includes(parsed.value)) fail('--host only accepts "antigravity", "opencode", "dsh", or "all"');
      options.host = parsed.value;
    } else if (argument.startsWith('--skills-dir=') || argument === '--skills-dir') {
      const parsed = readValue(argument, index, '--skills-dir');
      index = parsed.index;
      if (!parsed.value) fail('--skills-dir requires a non-empty path');
      options.skillsDir = path.resolve(expandHome(parsed.value));
    } else if (argument.startsWith('--plugin-dir=') || argument === '--plugin-dir') {
      const parsed = readValue(argument, index, '--plugin-dir');
      index = parsed.index;
      if (!parsed.value) fail('--plugin-dir requires a non-empty path');
      options.pluginDir = path.resolve(expandHome(parsed.value));
    } else if (argument.startsWith('--opencode-plugin-dir=') || argument === '--opencode-plugin-dir') {
      const parsed = readValue(argument, index, '--opencode-plugin-dir');
      index = parsed.index;
      if (!parsed.value) fail('--opencode-plugin-dir requires a non-empty path');
      options.opencodePluginDir = path.resolve(expandHome(parsed.value));
    } else if (argument.startsWith('--config-path=') || argument === '--config-path') {
      const parsed = readValue(argument, index, '--config-path');
      index = parsed.index;
      if (!parsed.value) fail('--config-path requires a non-empty path');
      options.configPath = path.resolve(expandHome(parsed.value));
    } else {
      fail(`Unknown option: ${argument}\nRun with --help to see usage.`);
    }
  }
  return options;
}

function assertSafeTarget(target, label) {
  const resolved = path.resolve(target);
  const forbidden = new Set([path.parse(resolved).root, os.homedir(), REPO_ROOT]);
  if (forbidden.has(resolved)) fail(`Refusing unsafe ${label} target path: ${resolved}`);
}

async function inspectPath(target) {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) {
      const link = await readlink(target);
      const resolved = path.resolve(path.dirname(target), link);
      const real = await realpath(target).catch(() => resolved);
      return { kind: 'symlink', link, resolved, real };
    }
    if (info.isDirectory()) {
      const entries = await readdir(target);
      return { kind: 'directory', empty: entries.length === 0, entries: entries.length };
    }
    return { kind: 'file' };
  } catch (error) {
    if (error.code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
}

async function sameSource(state, source) {
  if (state.kind !== 'symlink') return false;
  const expected = await realpath(source).catch(() => path.resolve(source));
  return state.real === expected || path.resolve(state.resolved) === path.resolve(source);
}

function log(message) {
  console.log(`[rex-install] ${message}`);
}

function plan(options, message) {
  console.log(options.dryRun ? `[rex-install][dry-run] ${message}` : `[rex-install] ${message}`);
}

async function ensureBoardBuild(options) {
  if (options.dryRun) {
    plan(options, 'Will build shared board dist/ artifacts, web/app.js, and web/vendor/');
    return;
  }
  await buildBoard({ quiet: true });
  log('Built shared board dist/ artifacts and web/app.js');
}

async function ensureAntigravityBuild(options) {
  if (options.dryRun) {
    plan(options, 'Will build Antigravity sidecar main.mjs and sync web/vendor/');
    return;
  }
  const { vendor } = await buildAntigravityPlugin({ quiet: true });
  for (const item of vendor) log(`Synced ${path.relative(REPO_ROOT, item.target)} (${item.bytes} bytes)`);
  log('Built Antigravity sidecar main.mjs');
}

async function ensureOpenCodeBuild(options) {
  if (options.dryRun) {
    plan(options, 'Will build OpenCode plugin bundles dist/server.js, dist/rpc.js, dist/plugin.toml, dist/init.js');
    return;
  }
  await buildOpenCodePlugin({ quiet: true });
  log('Built OpenCode plugin dist/ artifacts');
}

async function ensureDshBuild(options) {
  if (options.dryRun) {
    plan(options, 'Will build DSH plugin dist/ artifacts and sync vendor/');
    return;
  }
  await buildDshPlugin({ quiet: true });
  log('Built DSH plugin dist/ and vendor/ assets (packages/rex-superagent-ui-dsh)');
}

function logDshInstallHint() {
  log(`DSH Desktop profile is managed by DSH itself: add ${path.relative(REPO_ROOT, DSH_UI_SOURCE)} in DSH Desktop > Plugins > Add plugin (or ask an agent to install_bundle it)`);
}

async function removeTarget(target) {
  await rm(target, { recursive: true, force: true });
}

async function prepareTarget(options, label, target, source, mode) {
  assertSafeTarget(target, label);
  const state = await inspectPath(target);
  if (state.kind === 'missing') return { action: 'create' };
  if (mode === 'link' && await sameSource(state, source)) {
    plan(options, `${label} is already symlinked to ${path.relative(REPO_ROOT, source) || source}; skipping`);
    return { action: 'skip' };
  }
  if (state.kind === 'directory' && state.empty) {
    plan(options, `${label} target exists as an empty directory; reusing: ${target}`);
    return { action: 'replace-empty' };
  }
  const reason = state.kind === 'symlink'
    ? `currently a symlink -> ${state.link}`
    : state.kind === 'directory'
      ? `currently a non-empty directory (${state.entries} entries)`
      : 'currently a file';
  if (!options.force) {
    fail(`${label} target already exists and is not a matching symlink: ${target}\n  ${reason}\n  Pass --force to overwrite.`);
  }
  plan(options, `Replacing existing ${label}: ${target} (${reason})`);
  return { action: 'replace' };
}

async function copySkill(options, target) {
  plan(options, `Copy skill ${path.relative(REPO_ROOT, SKILL_SOURCE)} -> ${target}`);
  if (options.dryRun) return;
  await mkdir(path.join(target, 'scripts'), { recursive: true });
  await mkdir(path.join(target, 'config'), { recursive: true });
  await cp(path.join(SKILL_SOURCE, 'SKILL.md'), path.join(target, 'SKILL.md'));
  await cp(path.join(SKILL_SOURCE, 'scripts/subagent_ctl.py'), path.join(target, 'scripts/subagent_ctl.py'));
  await cp(path.join(SKILL_SOURCE, 'config/agents.default.json'), path.join(target, 'config/agents.default.json'));
  await chmod(path.join(target, 'scripts/subagent_ctl.py'), 0o755).catch(() => {});
}

async function copyUi(options, target) {
  plan(options, `Copy Antigravity plugin ${path.relative(REPO_ROOT, UI_SOURCE)} -> ${target} (excluding tests/ and node_modules/)`);
  if (options.dryRun) return;
  await mkdir(target, { recursive: true });
  const filter = entry => !COPY_EXCLUDES.has(path.basename(entry));
  for (const entry of UI_ENTRIES) {
    await cp(path.join(UI_SOURCE, entry), path.join(target, entry), { recursive: true, filter });
  }
}

async function copyOpenCodeUi(options, target) {
  plan(options, `Copy OpenCode plugin ${path.relative(REPO_ROOT, path.join(OPENCODE_UI_SOURCE, 'dist'))} -> ${target} (${OPENCODE_UI_DIST_ENTRIES.join(', ')})`);
  if (options.dryRun) return;
  await mkdir(target, { recursive: true });
  for (const entry of OPENCODE_UI_DIST_ENTRIES) {
    await cp(path.join(OPENCODE_UI_SOURCE, 'dist', entry), path.join(target, entry), { recursive: true });
  }
}

async function linkPackage(options, label, target, source) {
  plan(options, `Create ${label} symlink ${target} -> ${path.relative(REPO_ROOT, source) || source}`);
  if (options.dryRun) return;
  await mkdir(path.dirname(target), { recursive: true });
  await symlink(source, target, 'dir');
}

async function installSkill(options, target) {
  if (options.mode === 'link') {
    const prepared = await prepareTarget(options, 'skill', target, SKILL_SOURCE, 'link');
    if (prepared.action === 'skip') return;
    if (prepared.action !== 'create' && !options.dryRun) await removeTarget(target);
    await linkPackage(options, 'skill', target, SKILL_SOURCE);
    return;
  }
  const prepared = await prepareTarget(options, 'skill', target, SKILL_SOURCE, 'copy');
  if (prepared.action === 'replace' && !options.dryRun) await removeTarget(target);
  await copySkill(options, target);
}

async function installUi(options, target) {
  if (options.mode === 'link') {
    const prepared = await prepareTarget(options, 'Antigravity plugin', target, UI_SOURCE, 'link');
    if (prepared.action === 'skip') return;
    if (prepared.action !== 'create' && !options.dryRun) await removeTarget(target);
    await linkPackage(options, 'Antigravity plugin', target, UI_SOURCE);
    return;
  }
  const prepared = await prepareTarget(options, 'Antigravity plugin', target, UI_SOURCE, 'copy');
  if (prepared.action === 'replace' && !options.dryRun) await removeTarget(target);
  await copyUi(options, target);
}

async function installOpenCodeUi(options, target) {
  const distSource = path.join(OPENCODE_UI_SOURCE, 'dist');
  if (options.mode === 'link') {
    const prepared = await prepareTarget(options, 'OpenCode plugin', target, distSource, 'link');
    if (prepared.action === 'skip') return;
    if (prepared.action !== 'create' && !options.dryRun) await removeTarget(target);
    await linkPackage(options, 'OpenCode plugin', target, distSource);
    return;
  }
  const prepared = await prepareTarget(options, 'OpenCode plugin', target, distSource, 'copy');
  if (prepared.action === 'replace' && !options.dryRun) await removeTarget(target);
  await copyOpenCodeUi(options, target);
}

async function initializeConfig(options) {
  assertSafeTarget(options.configPath, 'config');
  const state = await inspectPath(options.configPath);
  const exists = state.kind !== 'missing';
  if (exists && !options.resetConfig) {
    plan(options, `Agent config already exists; preserving (--force never overwrites config): ${options.configPath}`);
    return;
  }
  plan(options, `${exists ? 'Resetting agent config (--reset-config)' : 'Initializing agent config'}: ${options.configPath}`);
  if (options.dryRun) return;
  const args = [path.join(SKILL_SOURCE, 'scripts/subagent_ctl.py'), 'init-config', '--path', options.configPath, '--json'];
  if (options.resetConfig) args.push('--force');
  const { stdout, stderr } = await execFileAsync('python3', args);
  if (stderr) process.stderr.write(stderr);
  const result = JSON.parse(stdout);
  log(`Agent config ${result.status}: ${result.path}`);
}

async function uninstallTarget(options, label, target) {
  assertSafeTarget(target, label);
  const state = await inspectPath(target);
  if (state.kind === 'missing') {
    plan(options, `${label} does not exist; skipping: ${target}`);
    return;
  }
  const detail = state.kind === 'symlink' ? `symlink -> ${state.link}` : state.kind === 'directory' ? 'directory' : 'file';
  plan(options, `Removing ${label} (${detail}): ${target}`);
  if (!options.dryRun) await removeTarget(target);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  const skillTarget = path.join(options.skillsDir, SKILL_NAME);
  const antigravityTarget = path.join(options.pluginDir, UI_NAME);
  const opencodeTarget = path.join(options.opencodePluginDir, UI_NAME);
  const doSkill = options.only !== 'ui';
  const doUi = options.only !== 'skill';
  const doAntigravity = doUi && (options.host === 'all' || options.host === 'antigravity');
  const doOpenCode = doUi && (options.host === 'all' || options.host === 'opencode');
  const doDsh = doUi && (options.host === 'all' || options.host === 'dsh');

  if (options.uninstall) {
    log(`Uninstall mode${options.dryRun ? ' (dry-run)' : ''}`);
    if (doSkill) await uninstallTarget(options, 'skill', skillTarget);
    if (doAntigravity) await uninstallTarget(options, 'Antigravity plugin', antigravityTarget);
    if (doOpenCode) await uninstallTarget(options, 'OpenCode plugin', opencodeTarget);
    if (doDsh) log('DSH Desktop plugin lives in the DSH profile: remove it from DSH Desktop > Plugins (no local files removed by this script)');
    log('Uninstall complete');
    return;
  }

  const { version } = await checkVersions({ quiet: true });
  log(`Release version: v${version}`);
  log(`${options.mode === 'link' ? 'Symlink' : 'Copy'} install mode${options.dryRun ? ' (dry-run)' : ''}`);
  if (doSkill) log(`Skill target: ${skillTarget}`);
  if (doAntigravity) log(`Antigravity plugin target: ${antigravityTarget}`);
  if (doOpenCode) log(`OpenCode plugin target: ${opencodeTarget}`);
  if (doDsh) log(`DSH plugin source (prepared, not installed by this script): ${DSH_UI_SOURCE}`);
  if (doAntigravity || doOpenCode || doDsh) await ensureBoardBuild(options);
  if (doAntigravity) await ensureAntigravityBuild(options);
  if (doOpenCode) await ensureOpenCodeBuild(options);
  if (doDsh) await ensureDshBuild(options);
  if (doSkill) {
    await installSkill(options, skillTarget);
    await initializeConfig(options);
  }
  if (doAntigravity) await installUi(options, antigravityTarget);
  if (doOpenCode) await installOpenCodeUi(options, opencodeTarget);
  if (doDsh) logDshInstallHint();
  log(options.dryRun ? 'Dry-run complete; no files were modified' : 'Installation complete');
}

main().catch(error => {
  console.error(`[rex-install] ${error.expected ? error.message : error.stack || error.message}`);
  process.exitCode = 1;
});
