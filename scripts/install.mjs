#!/usr/bin/env node
import { chmod, cp, lstat, mkdir, readdir, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { syncVendor } from '../packages/rex-superagent-ui-antigravity/scripts/sync-vendor.mjs';
import { runBuild as buildOpenCodePlugin } from '../packages/rex-superagent-ui-opencode/scripts/build.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SKILL_SOURCE = path.join(REPO_ROOT, 'packages/rex-superagent-skill');
const UI_SOURCE = path.join(REPO_ROOT, 'packages/rex-superagent-ui-antigravity');
const OPENCODE_UI_SOURCE = path.join(REPO_ROOT, 'packages/rex-superagent-ui-opencode');
const execFileAsync = promisify(execFile);
const SKILL_NAME = 'rex-superagent';
const UI_NAME = 'rex-superagent-ui';
const UI_ENTRIES = ['plugin.json', 'assets', 'rules', 'sidecars'];
const OPENCODE_UI_ENTRIES = ['package.json', 'dist'];
const COPY_EXCLUDES = new Set(['node_modules', 'tests', '.tmp', '.temp', '.git', '.DS_Store', 'package-lock.json']);

const HELP = `用法: node scripts/install.mjs [选项]

把 rex-superagent 技能与宿主 UI 插件（Antigravity / OpenCode）安装到本机（默认复制部署）。

默认路径:
  技能:            ~/.agents/skills/rex-superagent
  Antigravity插件: ~/.gemini/config/plugins/rex-superagent-ui
  OpenCode插件:    ~/.config/opencode/plugins/rex-superagent-ui
  Agent配置:       ~/.rex-superagent/agents.json（可通过 REX_SUPERAGENT_CONFIG 覆盖）

选项:
  --link                       开发软链模式：完成同步/构建后，用软链指向仓库内的包目录
  --force                      允许替换技能/插件目录，但绝不重置已有用户 Agent 配置
  --config-path=<path>         自定义 Agent 配置路径（优先于 REX_SUPERAGENT_CONFIG）
  --reset-config               显式重置 Agent 配置为默认模板（仅在安装包含 skill 时生效）
  --uninstall                  移除目标技能和/或插件目录或软链
  --only=skill                 仅操作技能
  --only=ui                    仅操作插件（按 --host 指定宿主）
  --host=antigravity|opencode|all
                               选择要安装的 UI 宿主（默认 all）
  --skills-dir=<path>          自定义技能安装父目录（默认 ~/.agents/skills）
  --plugin-dir=<path>          自定义 Antigravity 插件父目录（默认 ~/.gemini/config/plugins）
  --opencode-plugin-dir=<path> 自定义 OpenCode 插件父目录（默认 ~/.config/opencode/plugins）
  --dry-run                    仅打印计划操作，不实际修改磁盘
  --help, -h                   打印本帮助

示例:
  node scripts/install.mjs                          # 复制安装技能 + Antigravity + OpenCode 插件
  node scripts/install.mjs --link                   # 软链安装，便于本地开发
  node scripts/install.mjs --only=ui --host=opencode --force
  node scripts/install.mjs --dry-run                # 预览将执行的操作
  node scripts/install.mjs --uninstall              # 卸载技能与两个宿主插件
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
      if (index + 1 >= argv.length) fail(`${prefix} 缺少路径参数`);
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
      if (!['skill', 'ui'].includes(parsed.value)) fail('--only 只支持 skill 或 ui');
      options.only = parsed.value;
    } else if (argument.startsWith('--host=') || argument === '--host') {
      const parsed = readValue(argument, index, '--host');
      index = parsed.index;
      if (!['antigravity', 'opencode', 'all'].includes(parsed.value)) fail('--host 只支持 antigravity、opencode 或 all');
      options.host = parsed.value;
    } else if (argument.startsWith('--skills-dir=') || argument === '--skills-dir') {
      const parsed = readValue(argument, index, '--skills-dir');
      index = parsed.index;
      if (!parsed.value) fail('--skills-dir 需要非空路径');
      options.skillsDir = path.resolve(expandHome(parsed.value));
    } else if (argument.startsWith('--plugin-dir=') || argument === '--plugin-dir') {
      const parsed = readValue(argument, index, '--plugin-dir');
      index = parsed.index;
      if (!parsed.value) fail('--plugin-dir 需要非空路径');
      options.pluginDir = path.resolve(expandHome(parsed.value));
    } else if (argument.startsWith('--opencode-plugin-dir=') || argument === '--opencode-plugin-dir') {
      const parsed = readValue(argument, index, '--opencode-plugin-dir');
      index = parsed.index;
      if (!parsed.value) fail('--opencode-plugin-dir 需要非空路径');
      options.opencodePluginDir = path.resolve(expandHome(parsed.value));
    } else if (argument.startsWith('--config-path=') || argument === '--config-path') {
      const parsed = readValue(argument, index, '--config-path');
      index = parsed.index;
      if (!parsed.value) fail('--config-path 需要非空路径');
      options.configPath = path.resolve(expandHome(parsed.value));
    } else {
      fail(`未知参数: ${argument}\n使用 --help 查看完整用法。`);
    }
  }
  return options;
}

function assertSafeTarget(target, label) {
  const resolved = path.resolve(target);
  const forbidden = new Set([path.parse(resolved).root, os.homedir(), REPO_ROOT]);
  if (forbidden.has(resolved)) fail(`${label}目标路径不安全，拒绝操作: ${resolved}`);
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

async function ensureVendor(options) {
  if (options.dryRun) {
    plan(options, '将运行 sync-vendor 生成 Antigravity web/vendor/');
    return;
  }
  const copied = await syncVendor({ quiet: true });
  for (const item of copied) log(`已同步 ${path.relative(REPO_ROOT, item.target)} (${item.bytes} bytes)`);
}

async function ensureOpenCodeBuild(options) {
  if (options.dryRun) {
    plan(options, '将构建 OpenCode 插件产物 dist/server.js, dist/rpc.js, dist/gui-experimental.cjs');
    return;
  }
  await buildOpenCodePlugin({ quiet: true });
  log('已构建 OpenCode 插件 dist/ 产物');
}

async function removeTarget(target) {
  await rm(target, { recursive: true, force: true });
}

async function prepareTarget(options, label, target, source, mode) {
  assertSafeTarget(target, label);
  const state = await inspectPath(target);
  if (state.kind === 'missing') return { action: 'create' };
  if (mode === 'link' && await sameSource(state, source)) {
    plan(options, `${label}已是指向 ${path.relative(REPO_ROOT, source) || source} 的软链，跳过`);
    return { action: 'skip' };
  }
  if (state.kind === 'directory' && state.empty) {
    plan(options, `${label}目标已存在但为空目录，将直接使用: ${target}`);
    return { action: 'replace-empty' };
  }
  const reason = state.kind === 'symlink'
    ? `当前是软链 -> ${state.link}`
    : state.kind === 'directory'
      ? `当前是非空目录（${state.entries} 项）`
      : '当前是文件';
  if (!options.force) {
    fail(`${label}目标已存在且非同源软链: ${target}\n  ${reason}\n  如需覆盖请追加 --force。`);
  }
  plan(options, `将替换现有${label}: ${target}（${reason}）`);
  return { action: 'replace' };
}

async function copySkill(options, target) {
  plan(options, `复制技能 ${path.relative(REPO_ROOT, SKILL_SOURCE)} -> ${target}`);
  if (options.dryRun) return;
  await mkdir(path.join(target, 'scripts'), { recursive: true });
  await mkdir(path.join(target, 'config'), { recursive: true });
  await cp(path.join(SKILL_SOURCE, 'SKILL.md'), path.join(target, 'SKILL.md'));
  await cp(path.join(SKILL_SOURCE, 'scripts/subagent_ctl.py'), path.join(target, 'scripts/subagent_ctl.py'));
  await cp(path.join(SKILL_SOURCE, 'config/agents.default.json'), path.join(target, 'config/agents.default.json'));
  await chmod(path.join(target, 'scripts/subagent_ctl.py'), 0o755).catch(() => {});
}

async function copyUi(options, target) {
  plan(options, `复制 Antigravity 插件 ${path.relative(REPO_ROOT, UI_SOURCE)} -> ${target}（排除 tests/ 与 node_modules/）`);
  if (options.dryRun) return;
  await mkdir(target, { recursive: true });
  const filter = entry => !COPY_EXCLUDES.has(path.basename(entry));
  for (const entry of UI_ENTRIES) {
    await cp(path.join(UI_SOURCE, entry), path.join(target, entry), { recursive: true, filter });
  }
}

async function copyOpenCodeUi(options, target) {
  plan(options, `复制 OpenCode 插件 ${path.relative(REPO_ROOT, OPENCODE_UI_SOURCE)} -> ${target}（package.json 与 dist/）`);
  if (options.dryRun) return;
  await mkdir(target, { recursive: true });
  for (const entry of OPENCODE_UI_ENTRIES) {
    await cp(path.join(OPENCODE_UI_SOURCE, entry), path.join(target, entry), { recursive: true });
  }
}

async function linkPackage(options, label, target, source) {
  plan(options, `创建软链 ${target} -> ${path.relative(REPO_ROOT, source) || source}`);
  if (options.dryRun) return;
  await mkdir(path.dirname(target), { recursive: true });
  await symlink(source, target, 'dir');
}

async function installSkill(options, target) {
  if (options.mode === 'link') {
    const prepared = await prepareTarget(options, '技能', target, SKILL_SOURCE, 'link');
    if (prepared.action === 'skip') return;
    if (prepared.action !== 'create' && !options.dryRun) await removeTarget(target);
    await linkPackage(options, '技能', target, SKILL_SOURCE);
    return;
  }
  const prepared = await prepareTarget(options, '技能', target, SKILL_SOURCE, 'copy');
  if (prepared.action === 'replace' && !options.dryRun) await removeTarget(target);
  await copySkill(options, target);
}

async function installUi(options, target) {
  if (options.mode === 'link') {
    const prepared = await prepareTarget(options, 'Antigravity插件', target, UI_SOURCE, 'link');
    if (prepared.action === 'skip') return;
    if (prepared.action !== 'create' && !options.dryRun) await removeTarget(target);
    await linkPackage(options, 'Antigravity插件', target, UI_SOURCE);
    return;
  }
  const prepared = await prepareTarget(options, 'Antigravity插件', target, UI_SOURCE, 'copy');
  if (prepared.action === 'replace' && !options.dryRun) await removeTarget(target);
  await copyUi(options, target);
}

async function installOpenCodeUi(options, target) {
  if (options.mode === 'link') {
    const prepared = await prepareTarget(options, 'OpenCode插件', target, OPENCODE_UI_SOURCE, 'link');
    if (prepared.action === 'skip') return;
    if (prepared.action !== 'create' && !options.dryRun) await removeTarget(target);
    await linkPackage(options, 'OpenCode插件', target, OPENCODE_UI_SOURCE);
    return;
  }
  const prepared = await prepareTarget(options, 'OpenCode插件', target, OPENCODE_UI_SOURCE, 'copy');
  if (prepared.action === 'replace' && !options.dryRun) await removeTarget(target);
  await copyOpenCodeUi(options, target);
}

async function initializeConfig(options) {
  assertSafeTarget(options.configPath, '配置');
  const state = await inspectPath(options.configPath);
  const exists = state.kind !== 'missing';
  if (exists && !options.resetConfig) {
    plan(options, `Agent 配置已存在保留跳过（--force 不影响配置）: ${options.configPath}`);
    return;
  }
  plan(options, `${exists ? '显式重置 Agent 配置（--reset-config）' : 'Agent 配置初始化创建'}: ${options.configPath}`);
  if (options.dryRun) return;
  const args = [path.join(SKILL_SOURCE, 'scripts/subagent_ctl.py'), 'init-config', '--path', options.configPath, '--json'];
  if (options.resetConfig) args.push('--force');
  const { stdout, stderr } = await execFileAsync('python3', args);
  if (stderr) process.stderr.write(stderr);
  const result = JSON.parse(stdout);
  log(`Agent 配置 ${result.status}: ${result.path}`);
}

async function uninstallTarget(options, label, target) {
  assertSafeTarget(target, label);
  const state = await inspectPath(target);
  if (state.kind === 'missing') {
    plan(options, `${label}不存在，跳过: ${target}`);
    return;
  }
  const detail = state.kind === 'symlink' ? `软链 -> ${state.link}` : state.kind === 'directory' ? '目录' : '文件';
  plan(options, `移除${label}（${detail}）: ${target}`);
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

  if (options.uninstall) {
    log(`卸载模式${options.dryRun ? '（dry-run）' : ''}`);
    if (doSkill) await uninstallTarget(options, '技能', skillTarget);
    if (doAntigravity) await uninstallTarget(options, 'Antigravity插件', antigravityTarget);
    if (doOpenCode) await uninstallTarget(options, 'OpenCode插件', opencodeTarget);
    log('卸载完成');
    return;
  }

  log(`${options.mode === 'link' ? '软链' : '复制'}部署模式${options.dryRun ? '（dry-run）' : ''}`);
  if (doSkill) log(`技能目标: ${skillTarget}`);
  if (doAntigravity) log(`Antigravity插件目标: ${antigravityTarget}`);
  if (doOpenCode) log(`OpenCode插件目标: ${opencodeTarget}`);
  if (doAntigravity) await ensureVendor(options);
  if (doOpenCode) await ensureOpenCodeBuild(options);
  if (doSkill) {
    await installSkill(options, skillTarget);
    await initializeConfig(options);
  }
  if (doAntigravity) await installUi(options, antigravityTarget);
  if (doOpenCode) await installOpenCodeUi(options, opencodeTarget);
  log(options.dryRun ? '计划输出完成，未修改磁盘' : '安装完成');
}

main().catch(error => {
  console.error(`[rex-install] ${error.expected ? error.message : error.stack || error.message}`);
  process.exitCode = 1;
});
