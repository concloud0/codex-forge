<p align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Codex Forge">
</p>

<h1 align="center">Codex Forge</h1>

<p align="center">
  <strong>Antigravity 并行 Codex 工作台插件（v0.1.0 · 自用测试版）</strong><br>
  <strong>简体中文</strong> · <a href="README.en.md">English</a> · <a href="https://github.com/concloud0/codex-forge/releases">Releases</a> · <a href="skills/codex-forge/SKILL.md">内置 Skill</a>
</p>

> [!NOTE]
> **当前状态：个人自用与小范围测试阶段**
> 本项目为个人基于原版深度改造并独立维护的版本，目前主要用于日常自用与朋友小范围试用验证。交互细节、配置项与内部实现可能随迭代持续调整，暂不提供正式版稳定性或长期兼容承诺；试用中遇到任何问题或建议欢迎随时反馈。

Codex Forge 通过本机官方 `codex app-server --stdio` 在 Antigravity 中并行驱动多个 Codex 任务。每轮执行运行在独立后台进程中（宿主机热重载不中断），任务记录、完成信号与会话黑板均隔离保存在本插件专属的 `${PLUGIN_DATA}` 目录内。

---

## 核心特性

- **隔离并行工作树**：支持 `worktree: true` 从已提交 `HEAD` 拉起 detached worktree，支持 `expected_base_commit` 基线校验、`preserve_subdir: true` 子目录映射，以及带仓库级锁与二次确认令牌的安全清理机制。
- **高密度零溢出侧边栏**：配置新任务的默认模型、推理强度、`service_tier` 与沙箱上限；实时查看执行阶段进度、协议 `tokenUsage` / 缓存命中率 / 上下文占比、彩色 Diff、原文与消毒 Markdown，并支持按状态筛选任务列表（`running` / `needs_cleanup` / `failed`）；在 320px / 420px 窄屏下无横向溢出。
- **多模态图片与会话黑板**：派发与返工均支持本地图片输入（`images` → 原生 `localImage`，每轮最多 8 张 PNG/JPEG/WebP/GIF，单张 ≤ 20 MiB）；内置会话黑板（`forge_board`）支持多 Agent 契约置顶与增量消息协作；支持可选单向龙语（L0–L3）。
- **省流、抗中断与精准验收**：事件驱动异步等待（`wait-job.mjs`，`max` / `ultra` / `persistent` 自动附带 `--timeout 3600`）；`codex_status` 优先提纯 `final_answer` 并支持单条回复分页/末页读取（超 16,000 个 UTF-16 代码单元默认首尾预览），列表模式按状态筛选后展示前 15 条；支持流式预览瘦身与 `excludeTurns: true` 低开销续接。

---

## 快速安装

### 运行前提
- **运行预构建插件**：Node.js ≥ 20、Antigravity、Git，以及已登录且支持 `codex app-server --stdio` 的新版官方 Codex CLI 或 Codex Desktop。
- **本地跑源码测试**：Node.js ≥ 22.18（推荐 24）并先执行 `npm ci`。

### 方式一：预构建包（推荐，免 `npm ci` / 免构建）

前往 [Releases](https://github.com/concloud0/codex-forge/releases) 下载对应压缩包并解压到 Antigravity 插件目录（内置纯 JS 运行依赖与预编译 `dist/monitor.html`）：

- **Windows**：下载 `codex-forge-v0.1.0.zip`，解压到 `%USERPROFILE%\.gemini\config\plugins\`（或直接在 PowerShell 运行下方命令），确认存在 `...\.gemini\config\plugins\codex-forge\plugin.json`：
  ```powershell
  Expand-Archive -LiteralPath .\codex-forge-v0.1.0.zip -DestinationPath "$HOME\.gemini\config\plugins"
  ```
- **macOS / Linux**：下载 `codex-forge-v0.1.0.tar.gz`，执行：
  ```sh
  mkdir -p "$HOME/.gemini/config/plugins"
  tar -xzf codex-forge-v0.1.0.tar.gz -C "$HOME/.gemini/config/plugins"
  ```

### 方式二：源码安装

在 PowerShell 或 macOS / Linux 终端执行：

```sh
git clone https://github.com/concloud0/codex-forge.git "$HOME/.gemini/config/plugins/codex-forge"
cd "$HOME/.gemini/config/plugins/codex-forge"
npm ci
node scripts/build-ui.mjs
```

### 启用与开箱试跑

1. 重载 Antigravity，在插件管理页确认 **Codex Forge** 已启用。
2. 在对话里先试一句打开面板并检查设置：
   > 打开 Codex Forge 侧边栏，检查当前模型和沙箱权限
3. 再用只读审查验证完整链路：
   > 让 Codex Forge 以只读模式审查当前 Git diff，按严重程度列出问题和文件位置。完成后核对报告，不改文件。

> [!IMPORTANT]
> **多插件共存与 Worktree 边界**
> - 若本机同时安装过旧版 `agy-whip-codex` 或其他 Codex 插件，建议停用旧插件，或在对话中明确使用 **`Codex Forge`** / **`/codex-forge`**，避免路由歧义。
> - 各 Codex 插件在各自命名空间内维护活跃 worktree 租约：**请勿将其他插件管理的 detached worktree 目录当作 `cwd` 复用**。若需多插件并行，请从同一个普通 Git 仓库出发，由各插件分别创建独立工作树。

---

## 工作流一览

| 阶段 | 关键动作与工具 |
| :--- | :--- |
| **1. 绑定会话** | 用当前 Conversation ID 调用 `open_codex_monitor` 绑定侧边栏，确认模型、推理强度、`service_tier` 与沙箱权限上限。 |
| **2. 派发任务** | 调用 `codex_dispatch`（严格只读任务传 `sandbox: "read-only"` 与 `enable_board: false`；并行写入加 `agent_name`、`worktree: true`、`wait_seconds: 0`，可传 `expected_base_commit` 与 `preserve_subdir: true`）。 |
| **3. 后台等待** | 运行返回的 `wait-job.mjs` 命令监听本轮信号（支持单任务或 `--mode any` / `all` 批量等待；收到 `{"keepalive":1}` 原样续等；需中止时调 `codex_abort` 并核验终态）。 |
| **4. 验收返工** | `codex_status` 读取提纯后的 `final_answer`（当前可写轮次且摘要可用时返回 `git_summary`；超 16,000 个 UTF-16 代码单元默认首尾预览，可用 `whip_count` + `response_offset`/`response_limit`/`response_tail` 翻页；省略 `job_id` 则按状态筛选并列出前 15 条）；按需用 `codex_trace` 查命令与错误；返工调 `codex_whip` 并传 `expected_whip_count` 防过期反馈（`TURN_CHANGED`）。 |
| **5. 合并清理** | 核对实际 diff 并集成代码后调用 `codex_worktree_cleanup`。存在未提交/被忽略文件、未合并提交、已初始化子模块或受限 Git filter（`DIRTY`），或孤儿目录（`ORPHAN`）时默认拒绝，须获明确授权并同时传入上次检查返回的 `whip_count` 与 5 分钟有效的一次性 `confirmation` 令牌方可 `force: true`（侧边栏 `read-only` 上限下禁止模型强制清理）。 |

---

## 进阶能力与配置

- **本地图片输入（`images`）**：`codex_dispatch` 与 `codex_whip` 均支持传入本地图片，例如 `[{"path":"artifacts/ui.png","detail":"high"}]`；自动校验扩展名、体积（≤ 20 MiB）与文件头魔数，历史记录仅保留轻量元数据。
- **会话黑板（`forge_board`）**：传入 `session_id` 时默认开启（单兵或无协商并行可传 `enable_board: false` 关闭）。子线程通过 `forge_board` 使用 `board_read`、`board_post`、`board_pin`（紧急阻塞发给 `overseer`，常规交接发给目标角色或 `all`），主 MCP 服务额外提供 `board_clear`。
- **完整编排规范**：详见插件内置的 [skills/codex-forge/SKILL.md](skills/codex-forge/SKILL.md)。

### 环境变量

| 环境变量 | 说明 |
| :--- | :--- |
| `CODEX_FORGE_ALLOWED_ROOTS` | 允许写入的绝对目录白名单（与 MCP roots 取交集；Windows 用 `;` 分隔，其他平台用 `:`）。 |
| `CODEX_FORGE_USE_MEMORIES` | 默认禁用 Codex memories；设为 `1` 时遵循本机 Codex 配置。 |
| `CODEX_FORGE_DISABLE_UPDATE_CHECK` | 设为 `1` 关闭 GitHub Release 更新检查（私有仓返回 404 时静默缓存空结果 6 小时）。 |
| `CODEX_FORGE_UI_HTML` | 指定自定义侧边栏 HTML 路径（默认直接使用内置 `dist/monitor.html`）。 |
| `CODEX_BINARY_PATH` / `CODEX_HOME` | 覆盖本机 Codex 可执行文件路径或配置目录。 |

---

## 本地开发与验证

运行下列构建与全量验证需要 **Node.js ≥ 22.18（推荐 24）**，请先执行 `npm ci` 安装开发依赖：

```sh
node scripts/build-ui.mjs
node --no-experimental-strip-types --test tests/*.test.mjs
node scripts/e2e-ui-browser.mjs --strict-overflow
```

浏览器 E2E 测试需要本机安装 Chromium、Chrome 或 Microsoft Edge（可通过 `BROWSER_PATH` 手动指定可执行文件）。

---

## 许可与致谢

Codex Forge 最初 fork 自 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)，沿用 [MIT License](LICENSE) 并完整保留原作者版权声明。第三方依赖与语料归属详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
