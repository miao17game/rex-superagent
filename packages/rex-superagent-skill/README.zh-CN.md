# @bigmogician/rex-superagent-skill

[English](README.md) · **简体中文**

Rex Superagent 编排技能包。通过一份配置驱动的主代理规则文件（`SKILL.md`）、默认配置模板（`config/agents.default.json`）和一个仅依赖 Python 3 标准库的命令行控制器（`scripts/subagent_ctl.py`），在 Rex 终端中发现、创建、复用、派发并监控 CLI Subagent。

## 包结构

```text
packages/rex-superagent-skill/
├── package.json                  # 包元信息与 test 脚本
├── SKILL.md                      # 技能声明（禁止自动加载）、配置驱动编排约束
├── config/
│   └── agents.default.json       # 默认 Agent 分工、前缀、启用状态与 CLI 参数模板
├── scripts/
│   └── subagent_ctl.py           # Python >= 3.7 控制器（零第三方依赖）
├── tests/
│   └── test_subagent_ctl.py      # Python unittest（16 个用例）
├── README.md
└── README.zh-CN.md
```

运行测试与校验（包含语法检查、`--help` 校验及 16 个 `unittest` 用例）：

```sh
# 在仓库根目录
pnpm --filter @bigmogician/rex-superagent-skill test

# 或在当前包目录直接运行
python3 -m py_compile scripts/subagent_ctl.py \
  && python3 scripts/subagent_ctl.py --help > /dev/null \
  && python3 -m unittest tests/test_subagent_ctl.py
```

`tests/test_subagent_ctl.py` 共 16 个用例，覆盖默认配置加载与 `agents --json`、默认家目录路径与 `REX_SUPERAGENT_CONFIG` 覆盖、字段级部分覆盖合并与受控标签匹配、CLI/模型/`--yolo` 覆盖、禁用与 `--allow-disabled` / 旧参数放行、自定义 Agent、`spawn` 默认可见 Tab 与 `--detached`、`init-config` 保留与 `--force` 重置、非法或不可读配置告警回退且不修改原文件，以及 `conversation_id` 环境变量优先级（`--conv-id` > `REX_SUPERAGENT_CONVERSATION_ID` > `DSH_SESSION_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `OPENCODE_SESSION_ID`）。

## Agent 分工与参数外置配置

`SKILL.md` 已改为配置驱动：主代理在派发任务前必须先运行 `subagent_ctl.py agents --json`，以返回的实时配置为准，不再依赖写死的固定表格。

- **默认配置模板**：内置于 `config/agents.default.json`（`version: 1`），定义 `opencode`、`codex`、`claude-code`、`pi`、`deepseek-harness`、`antigravity` 共 6 个 Agent 的 `enabled`、`prefix`、`role`、`avoid`、`cli`、`yolo_cli`（codex）、`model_flag`、`default_model`。
- **用户配置文件路径**：默认 `~/.rex-superagent/agents.json`，可通过环境变量 `REX_SUPERAGENT_CONFIG` 覆盖（支持 `~/`）。
- **合并与回退机制**：按 Agent 维度做字段级合并，未填写的字段自动从 `config/agents.default.json` 补齐；也支持按完整字段结构新增自定义 Agent。当用户配置不存在、不可读或 JSON/字段校验失败时，控制器向 stderr 打印告警并安全回退到默认配置，绝不覆写原文件。
- **初始化与重置**：运行 `init-config` 可生成默认配置文件，默认不覆盖已有文件（返回 `status: "skipped"`）；仅当显式传入 `init-config --force` 时重置。使用仓库安装脚本 `scripts/install.mjs` 安装包含 skill 时会自动初始化该配置，安装器的 `--force` 仅覆盖技能/插件目录，如需重置配置须另传 `--reset-config`（自定义路径传 `--config-path`）。
- **模型优先级**：`spawn --model` > 生效配置中的 `default_model` > 对应 CLI 自身默认模型。

`~/.rex-superagent/agents.json` 覆盖示例（只需写出要调整的字段）：

```json
{
  "version": 1,
  "agents": {
    "codex": {
      "default_model": "gpt-5.4",
      "role": "局部复杂逻辑、接口设计与高难度重构"
    },
    "pi": {
      "enabled": true,
      "avoid": "直接修改业务代码"
    },
    "deepseek-harness": {
      "enabled": true,
      "role": "深度排查与备选推理",
      "avoid": "文档编写"
    }
  }
}
```

## 会话定位与受控边界

### Rex CLI 探测顺序

`subagent_ctl.py` 按以下顺序查找 `rex` CLI（macOS 显式排除 `/Applications/Rex.app/Contents/MacOS/Rex` 桌面程序）：

1. 环境变量 `REX_BIN`
2. 系统 `PATH`
3. macOS：`~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex` 及 `Versions/*`（按版本号降序） -> `~/.local/bin/rex` -> `/opt/homebrew/bin/rex` -> `/usr/local/bin/rex`
4. Linux / 其他 POSIX：`~/.local/bin/rex` -> `/usr/local/bin/rex` -> `/usr/bin/rex` -> `/bin/rex`

### 会话解析顺序

对 `list`、`spawn`、`stop --all` 生效：

1. 显式传入的 `--session`
2. 显式传入的 `--cwd` 与现有会话中块路径匹配（含父级 Git 仓库根目录）
3. 当前 `$REX_BLOCK` 所在的 Rex 会话（`rex whoami --json`）
4. 当前工作目录 `pwd` 与现有会话匹配
5. 仅 `spawn`：以上都未命中时，自动创建以目录名命名的 Rex 会话；`list` 不会建新会话，直接返回 `session_source: "none"`

单块操作（`inspect`、`send`、`wait`、`watch`、`approve`、`stop <block_id>`）默认通过 `rex block inspect` 自动反查所属会话，无需每次手传 `--session`。

### 受控命名规则

受控子代理的标签必须符合 `<前缀> - <主题>`，前缀以当前生效配置（`agents --json`）为准。默认前缀如下：

- `claude-code` -> `CC`
- `codex` -> `Cdx`
- `opencode` -> `OC`
- `pi` -> `Pi`
- `deepseek-harness` -> `DSH`（默认禁用，可用 `--allow-disabled` 或 `--allow-dsh` 临时放行）
- `antigravity` -> `Agy`（默认禁用，可用 `--allow-disabled` 或 `--allow-antigravity` 临时放行）

用户个人 Tab 或手动改名后的窗口视为 `unmanaged`。`list` 默认过滤它们；`send`、`approve`、`stop` 默认拒绝操作，除非显式传 `--allow-unmanaged`。

## `subagent_ctl.py` 子命令速查

所有子命令均支持 `--json` 输出结构化结果，也支持 `<subcommand> --help` 查看完整参数。

| 子命令 | 用途 | 关键参数与默认行为 |
| :--- | :--- | :--- |
| `agents` | 查询当前生效的 Agent 路由与启动参数配置（主代理派发前调用） | `--json`（输出 `version`、`config_path`、`config_exists` 与合并后的 `agents`） |
| `init-config` | 初始化用户 Agent 配置文件，默认不覆盖已有文件 | `--path <path>`（默认 `$REX_SUPERAGENT_CONFIG` 或 `~/.rex-superagent/agents.json`）、`--force`（显式重置为默认模板）、`--json`（返回 `created` 或 `skipped`） |
| `list` | 列出受控子代理及状态（`idle` / `busy` / `waiting_approval` / `error` / `exited`） | `--session`、`--cwd`、`--agent`、`--lines`（默认 12）；默认排除非代理、自身 `$REX_BLOCK`、`antigravity` 和非受控 Tab，可用 `--include-unmanaged` / `--include-antigravity` / `--include-self` 放开 |
| `inspect <block_id>` | 查看指定块的进程、子进程 PID、工作目录与尾部输出 | `--session`、`--lines`（默认 40） |
| `spawn` | 创建受控子代理并可选下发首个任务 | 必填 `--agent`；常用 `--cwd`、`--topic` / `--label`、`--model`（优先级：`--model` > 配置 `default_model` > 默认）、`--yolo`（仅支持配置了 `yolo_cli` 的 Agent，默认仅 `codex`）、`--allow-disabled`（放行任意禁用 Agent，兼容 `--allow-dsh` / `--allow-antigravity`）、`--conv-id`、`--wait-ready`（`--ready-timeout` 默认 30s）、`--task` / `--task-file`、`--auto-done` / `--done-file`、`--wait`（`--timeout` 默认 180s）。布局默认在当前 Rex 桌面打开可见 Tab（等价于 `--window`）；仅当明确希望后台隐藏运行不改动桌面布局时显式传 `--detached`（`--cols` 120，`--rows` 36，不可与 `--window`/`--split` 混用）；也可用 `--split right\|left\|above\|below --target-block <id>` 分屏 |
| `send <block_id>` | 向已有的 `idle` 受控子代理追加任务 | `--task` / `--task-file`、`--auto-done` / `--done-file`、`--conv-id`、`--force`（跳过忙碌状态检查）、`--wait`（`--timeout` 默认 180s）、`--allow-unmanaged` |
| `wait <block_id>` | 同步轮询短任务直到 `idle` 或 `exited`（不检查完成标记文件） | `--timeout`（默认 180s）、`--interval`（默认 2s）、`--lines`（默认 40） |
| `watch <block_id>` | 监听子代理真实完成，供主代理放后台实现异步唤醒 | `--done-file`（推荐）、`--timeout`（默认 600s）、`--interval`（默认 2s）、`--debounce`（默认 6s，无 `--done-file` 时的空闲稳定窗口）、`--ignore-children`、`--lines`（默认 40）。完成返回退出码 `0`，超时/异常/等待审批返回 `2` |
| `approve <block_id>` | 放行 `waiting_approval` 权限或信任目录弹窗 | `--text`（按键前先输入的文本，如 `y`）、`--key`（默认 `enter`）、`--allow-unmanaged` |
| `temp-dir` | 解析并创建工作区被 `.gitignore` 忽略的临时目录 | `--cwd`；按 `.tmp` > `.temp` > `logs` > `tmp` > `temp` 优先级检查。Git 仓库中 5 个均未被忽略时直接报错 |
| `stop [block_ids...]` | 中断（发送 `Ctrl+C`）或关闭一个或多个受控块 | `--close`（关闭块而非发 Ctrl+C）、`--all`、`--agent`、`--idle-only`、`--session`、`--cwd`、`--allow-unmanaged` |

长 Prompt 保护：当 `--task` / `--task-file` 文本包含换行或长度 `>= 200` 字符时，控制器会自动把正文写入 `<temp_dir>/rex-task-<ts>-<pid>.md`，再向终端发送一行读取指令，避免 TUI 多行粘贴丢字或提前回车（无法获取临时目录时回退到括号粘贴 `\x1b[200~...\x1b[201~`）。

## `registry.json` 与 `done_file` 机制

### 1. 任务注册表（`registry.json`）

- 默认路径：`~/.local/state/rex-superagent/registry.json`（可通过环境变量 `REX_SUPERAGENT_REGISTRY` 覆盖）。
- 并发安全：写入时通过 `<registry>.lock` 加 `fcntl.flock` 排他锁，并经临时文件 `fsync` + `os.replace` 原子替换；单次更新失败仅向 stderr 打印警告，不中断主命令。
- 触发时机：`spawn`、`send`、`watch`、`approve`、`stop`（`interrupt` / `close`）都会以增量合并方式更新对应 `block_id` 记录，不会在局部事件里覆盖早期写入的 `cwd`、`topic` 等身份信息。
- 关键字段：`block_id`、`session_id`、`window_id`、`placement`、`label`、`topic`、`agent_type`、`cwd`、`model`、`conversation_id`（取 `--conv-id` > `REX_SUPERAGENT_CONVERSATION_ID` > `DSH_SESSION_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `OPENCODE_SESSION_ID`）、`task_summary`（截断至 240 字符）、`done_file`、`done_detected`、`last_action`、`status_hint`、`created_at`、`updated_at`、`closed`。
- 宿主 UI 看板直接读取这份文件，用来关联「当前对话」任务、展示任务摘要和判断完成标记是否落盘。

### 2. 完成契约（`done_file`）

子代理在跑测试或拉起后台任务时，终端表面可能短暂回到输入提示符（假空闲）。完成契约用来消除这种误判：

1. 在 `spawn` 或 `send` 时传 `--auto-done`（或显式 `--done-file <path>`）。`--auto-done` 会在工作区被忽略的临时目录下生成 `rex-done-<agent>-<ts>-<pid>.json`，并清理同名旧文件。
2. 控制器在 Prompt 末尾自动附加 `[Completion Contract]`，明确要求子代理只在所有任务、构建、测试和后台进程完全结束后写入简短 JSON 或文本摘要到该路径。
3. 主代理用 `watch <block_id> --done-file <path> --json` 后台等待：
   - 发现文件存在且字节数 `> 0` 时，等待 `0.5s` 读取内容（自动解析 JSON 或保留原文），返回 `completed: true, reason: "done_file"`，退出码 `0`。
   - 若连续 2 次轮询检测到 `waiting_approval`，提前返回 `completed: false, reason: "waiting_approval"`，方便主代理介入审批。
   - 若未传 `--done-file`，退回到启发式判定：需同时满足 `status == "idle"`、无活跃子进程（除非 `--ignore-children`）且尾部输出连续稳定超过 `--debounce` 秒（`reason: "idle_debounced"`）。
