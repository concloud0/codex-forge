<img src="assets/logo.svg" width="80" height="80" alt="Codex Forge">

# Codex Forge · v0.1.0

**简体中文** · [English](README.en.md) · [项目仓库](https://github.com/concloud0/codex-forge)

Codex Forge 是 Antigravity 插件，通过本机官方 `codex app-server --stdio` 并行运行 Codex 任务。每轮任务由独立的后台 runner 执行，宿主热重载时可继续运行。任务记录、完成信号和会话黑板保存在 `${PLUGIN_DATA}`。

## 安装

运行预构建插件需要 Node.js ≥ 20、Antigravity、Git 和已登录且支持 `app-server --stdio` 的官方 Codex CLI 或 Desktop。

- **预构建包**　从 [Releases](https://github.com/concloud0/codex-forge/releases) 下载 `codex-forge-v0.1.0.zip` 或 `.tar.gz`，解压至 `~/.gemini/config/plugins/`。确认 `codex-forge/plugin.json` 位于插件目录下。预构建包包含运行依赖和 `dist/monitor.html`。
- **源码安装**　在 PowerShell 或 macOS / Linux 终端执行以下命令。

```sh
git clone https://github.com/concloud0/codex-forge.git "$HOME/.gemini/config/plugins/codex-forge"
cd "$HOME/.gemini/config/plugins/codex-forge"
npm ci
node scripts/build-ui.mjs
```

重载 Antigravity，输入「打开 Codex Forge 侧边栏，检查当前模型和沙箱权限」。可用以下请求验证只读工作流。

> 让 Codex Forge 以只读模式审查当前 Git diff，按严重程度列出问题和文件位置。完成后核对报告，不改文件。

## 从派发到验收

1. **绑定会话**　用当前 Conversation ID 作为 `session_id` 调用 `open_codex_monitor`。侧边栏可设置模型、推理强度、`service_tier` 和沙箱权限上限。列表按任务 ID 增量更新，窄面板内长路径和标题不会撑宽页面。支持查看额度、彩色 Diff、原文与净化后的 Markdown，以及可选的单向龙语（L0–L3）。
2. **隔离并行写入**　为每个 `codex_dispatch` 设置独立的 `agent_name`、`worktree: true` 和 `wait_seconds: 0`。detached worktree 只含已提交的 HEAD。将 `git rev-parse HEAD` 的结果传给 `expected_base_commit`，基线不符时停止派发。`preserve_subdir: true` 将原 `cwd` 映射为新检出目录中的 `executionCwd`。若必须隔离，写入前核实实际目录、Git common dir 和基线，普通只读或非 Git 任务可能跳过建树。
3. **等待本轮完成**　运行返回的 `wait-job.mjs` 命令，按 `job_id` 和 `whip_count` 监听文件事件。批量等待支持 `any` / `all`，含 `max`、`ultra` 或 `persistent` 的命令自动加上 `--timeout 3600`。收到 `{"keepalive":1}` 时复用原命令。用 `codex_abort` 中断当前轮。
4. **验收与返工**　`codex_status` 优先提取 `final_answer`，分离过程消息。超过 16,000 个 UTF-16 代码单元时默认返回首尾。按 `whip_count` 锁定轮次，用 `response_offset`、`response_limit` 翻页或 `response_tail: true` 取末页。检查实际 diff 并运行测试。`codex_whip` 在原线程继续，传 `expected_whip_count` 可拒绝过期反馈（`TURN_CHANGED`）。
5. **合并后清理**　核对工作区身份与未提交改动，再调用 `codex_worktree_cleanup`。仅在明确授权丢弃改动或移除孤立工作树后使用 `force`。

**多插件并行**　各 Codex 插件在各自的命名空间中跟踪活跃工作树租约。请勿将其他插件管理的 detached worktree 用作 `cwd`。可以从同一个普通 Git 仓库出发，让各插件分别创建独立工作树并行运行。

## 输入、协作与诊断

- **图片**　派发和返工均接受 `images`，例如 `[{"path":"artifacts/ui.png","detail":"high"}]`。每轮最多 8 张 PNG、JPEG、WebP 或 GIF，每张 ≤ 20 MiB。校验扩展名、大小和文件头后通过 `localImage` 传给 Codex，提示历史仅保留图片元数据。
- **会话黑板**　显式传入 `session_id` 时默认启用，可用 `enable_board: false` 关闭。`board_pin` 固定契约，`board_post` 留言，`board_read` 按序号增量读取，`board_clear` 选择性清理。工作线程通过 `forge_board` 访问绑定会话，紧急消息发给 `overseer`，普通交接发给目标角色或 `all`。
- **Git 与筛选**　`git_summary` 提供当前 HEAD、已跟踪改动数、未跟踪文件预览及截断状态。省略 `job_id` 时，`codex_status` 先按 `all`、`running`、`needs_cleanup` 或 `failed` 筛选，再分页。`include_wait_command: true` 覆盖筛选范围内所有运行中的轮次。
- **协议观测**　按需用 `codex_trace` 查看命令、退出码、补丁和错误。进度流使用轻量预览，单任务最多保留 200 条事件。恢复线程优先发送 `excludeTurns: true`。侧边栏展示协议返回的 `tokenUsage`、缓存命中率、上下文占用、模型改派和上下文压缩诊断。六个阶段为 `launch → checkout → connect → running → snapshot → terminal`，按任务类型跳过不适用阶段。

## 配置与验证

| 环境变量 | 用途 |
| --- | --- |
| `CODEX_FORGE_ALLOWED_ROOTS` | 允许写入的绝对目录，与 MCP roots 取交集。Windows 用分号分隔，其他平台用冒号。 |
| `CODEX_FORGE_USE_MEMORIES` | 默认禁用 memories，设为 `1` 允许采用 Codex 配置。 |
| `CODEX_FORGE_DISABLE_UPDATE_CHECK` | 设为 `1` 关闭 GitHub Release 检查。 |
| `CODEX_FORGE_UI_HTML` | 指定自定义面板 HTML 路径。 |
| `CODEX_BINARY_PATH` / `CODEX_HOME` | 指定 Codex 可执行文件或配置目录。 |

运行下列源码测试需要 Node.js ≥ 22.18（可用 24），并先执行 `npm ci` 安装开发依赖。

```sh
node scripts/build-ui.mjs
node --no-experimental-strip-types --test tests/*.test.mjs
node scripts/e2e-ui-browser.mjs --strict-overflow
```

浏览器验证需要本地 Chromium、Chrome 或 Edge，可用 `BROWSER_PATH` 指定。完整委派规则见 [内置 Skill](skills/codex-forge/SKILL.md)。

## 许可与来源

Codex Forge 最初 fork 自 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)，沿用 [MIT License](LICENSE)，保留原作者版权声明。第三方组件及语料授权见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
