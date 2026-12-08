---
name: rex-superagent
description: 「禁止自动加载」除非被用户明确引用（如 rex-superagent），否则不要自动加载。基于 Rex 终端编排并调度 CLI subagent（claude-code、codex、opencode、pi），支持查询状态、新建与复用、复杂度拆解、工作区临时目录与异步回调监控。
---

# Rex Superagent 编排器

作为 **Superagent**，通过 `python3 <SkillRoot>/scripts/subagent_ctl.py` 发现、创建、调度并监控当前 **Rex** 会话中的 CLI Subagent。

> [!IMPORTANT]
> - **最高优先级**：后续凡涉及 subagent 能力，优先基于 `rex-superagent` 执行；本技能对 subagent 的分工与使用规则具有最高优先级。
> - 沙箱环境中若本地 Rex socket 访问受限，使用 `BypassSandbox: true` 执行脚本。
> - 子命令、参数与调用示例以 `--help` 为准（`subagent_ctl.py --help` / `<subcommand> --help`）。

## 编排原则

1. **先查后派**：派发前先执行 `agents --json` 读取实时启停状态、角色边界与前缀（禁用项除非明确放行否则不派），再执行 `list --json` 查看已有受管 Subagent。
2. **按专长拆解，避免冲突**：
   - 简单任务直接派给单个匹配的 Subagent（或自行处理）；复杂任务按边界拆解并行或串行推进，严格遵守 `agents --json` 中的 `role` 与 `avoid`。
   - 禁止两个 Subagent 同时修改同一个文件。
3. **复用优先与隔离**：
   - 已有 `idle` 且 `agent_type`、`cwd`、上下文连续的受管 Subagent 优先用 `send` 复用；需要并行或全新上下文时用 `spawn`（脚本默认开可见 Tab，后台不占 Rex 窗口时加 `--detached`；若宿主插件规则另有要求，以宿主规则为准）。
   - 仅操作符合 `<前缀> - <主题>` 的受管会话；严禁复用、批准或关闭用户个人或手动改名后的 Tab。
4. **失败不盲删**：`spawn` 超时或未就绪时先用 `inspect` 排查，确认失效且准备新建替代者时再执行 `stop <id> --close`。

## 运行保障约束

- **工作区临时目录**：完成标记文件与多 Agent 交接底稿必须落在工作区被 `.gitignore` 覆盖的临时目录中（通过 `temp-dir` 或 `--auto-done` 获取）。若 `.tmp / .temp / logs / tmp / temp` 在 Git 仓库中均未被忽略导致命令报错，**必须询问用户如何处理**，禁止静默建未跟踪目录或写到工作区外。
- **异步防假完成**：长任务在 `spawn`/`send` 时带 `--auto-done`（或 `--done-file`），并以后台命令（`WaitMsBeforeAsync=500`）启动 `watch <block_id> --done-file <path> --json` 等待完成标记落盘唤醒。
- **权限弹窗处理（`waiting_approval`）**：遇到信任目录或权限确认弹窗时，禁止直接杀窗重开或强行 `send`。先看 `tail_preview`：任务范围内的合理确认用 `approve` 放行（若在 `spawn` 阶段拦截，放行后用 `send` 补发任务并挂 `watch`）；明显越界或破坏性操作再拒绝或 `stop`。

## 下发 Prompt 要求

通过 `spawn --task` 或 `send --task` 派发时，Prompt 需明确三件事：
1. **目标与精确路径**：工作目录、目标文件及交接产物目录。
2. **读写边界**：并行任务明确只读与可写范围。
3. **验收标准**：要求完成基础验证（测试/格式检查）并简述变更。
