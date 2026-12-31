<p align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Codex Forge">
</p>

<h1 align="center">Codex Forge</h1>

<p align="center">
  <strong>Parallel Codex Workbench Plugin for Antigravity (v0.1.0 · Personal Use & Testing)</strong><br>
  <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="https://github.com/concloud0/codex-forge/releases">Releases</a> · <a href="skills/codex-forge/SKILL.md">Built-in Skill</a>
</p>

> [!NOTE]
> **Status: Personal Use & Small-Group Testing**
> Codex Forge is an independently maintained, heavily customized fork currently intended for personal daily use and small-group testing. UI details, configuration options and internal protocol adaptations may change quickly between iterations without stability or backward-compatibility guarantees. Feedback and bug reports are welcome.

Codex Forge runs parallel Codex jobs inside Antigravity via the official local `codex app-server --stdio` interface. Each turn executes in a detached background process that survives host hot reloads. Job histories, completion signals and conversation blackboards are stored in this plugin's isolated `${PLUGIN_DATA}` directory.

---

## Highlights

- **Isolated parallel worktrees**: Launch detached Git worktrees from committed `HEAD` (`worktree: true`), pin base commits with `expected_base_commit`, map subdirectories via `preserve_subdir: true`, and clean up safely under repository-level locking and single-use force confirmation tokens.
- **Zero-overflow sidebar workbench**: Configure defaults for new jobs (model, reasoning effort, `service_tier` and sandbox ceiling) and watch live stage progress, protocol `tokenUsage` / cache hit rate / context usage, colored diffs, raw or sanitized Markdown, and status-filtered job lists (`running`, `needs_cleanup`, `failed`) with zero horizontal overflow at 320px and 420px.
- **Multimodal images & conversation blackboard**: Both dispatch and follow-up turns accept local images (`images` → native `localImage`, up to 8 PNG/JPEG/WebP/GIF files per turn, ≤ 20 MiB each); built-in session blackboards (`forge_board`) coordinate parallel workers; optional Dragon-Speak tone levels (L0–L3).
- **Compact & reload-resilient**: Event-driven async waits (`wait-job.mjs`, auto `--timeout 3600` for `max` / `ultra` / `persistent`), `final_answer` purification with single-job paged/tail reads (> 16,000 UTF-16 code units default to head + tail) and status-filtered top-15 job listing, slimmed streaming previews and `excludeTurns: true` thread resumes.

---

## Quick Install

### Prerequisites
- **Prebuilt plugin**: Node.js ≥ 20, Antigravity, Git, and a signed-in official Codex CLI or Desktop installation supporting `codex app-server --stdio`.
- **Running source tests**: Node.js ≥ 22.18 (24 recommended) after `npm ci`.

### Option 1: Prebuilt Archive (Recommended, no `npm ci` or build step)

Download the prebuilt archive from [Releases](https://github.com/concloud0/codex-forge/releases) (includes pure-JS runtime dependencies and prebuilt `dist/monitor.html`) and extract it into Antigravity's plugins folder:

- **Windows**: Extract `codex-forge-v0.1.0.zip` into `%USERPROFILE%\.gemini\config\plugins\` (or run the PowerShell command below) and verify `...\.gemini\config\plugins\codex-forge\plugin.json` exists:
  ```powershell
  Expand-Archive -LiteralPath .\codex-forge-v0.1.0.zip -DestinationPath "$HOME\.gemini\config\plugins"
  ```
- **macOS / Linux**:
  ```sh
  mkdir -p "$HOME/.gemini/config/plugins"
  tar -xzf codex-forge-v0.1.0.tar.gz -C "$HOME/.gemini/config/plugins"
  ```

### Option 2: Install from Source

Run in PowerShell or a macOS / Linux shell:

```sh
git clone https://github.com/concloud0/codex-forge.git "$HOME/.gemini/config/plugins/codex-forge"
cd "$HOME/.gemini/config/plugins/codex-forge"
npm ci
node scripts/build-ui.mjs
```

### Enable & Smoke Test

1. Reload Antigravity and make sure **Codex Forge** is enabled in Plugins / Customizations.
2. Open the sidebar and verify your model & sandbox settings:
   > Open the Codex Forge sidebar and check the current model and sandbox settings.
3. Try a read-only code review:
   > Have Codex Forge review the current Git diff in read-only mode. List findings by severity with file locations and verify the report without editing any files.

> [!IMPORTANT]
> **Coexisting with Other Codex Plugins & Worktree Leases**
> - If you also have `agy-whip-codex` or another Codex plugin installed, disable the older plugin or explicitly invoke **`Codex Forge`** / **`/codex-forge`** to avoid tool-routing ambiguity.
> - Each Codex plugin tracks active worktree leases in its own namespace. **Never reuse a detached worktree managed by another plugin as `cwd`.** Multiple plugins can still run in parallel by creating separate worktrees from the same normal Git repository.

---

## Workflow Overview

| Stage | Key Actions & Tools |
| :--- | :--- |
| **1. Bind session** | Call `open_codex_monitor` with the current Conversation ID as `session_id` to bind the sidebar and verify model, effort, `service_tier` and sandbox ceiling. |
| **2. Dispatch** | Call `codex_dispatch` (pass `sandbox: "read-only"` and `enable_board: false` for strict read-only audits; for parallel writers pass distinct `agent_name`, `worktree: true`, `wait_seconds: 0`, plus optional `expected_base_commit` and `preserve_subdir: true`). |
| **3. Async wait** | Run the returned `wait-job.mjs` command (`--mode any` or `all` for batches; repeat on `{"keepalive":1}`; use `codex_abort` to request interruption and verify terminal status). |
| **4. Verify & follow up** | Inspect `final_answer` (and `git_summary` on current writable turns when available) via `codex_status` (replies > 16,000 UTF-16 code units default to head + tail; page with `whip_count` + `response_offset`/`response_limit`/`response_tail`; omit `job_id` to filter and list the top 15 jobs); inspect commands and errors on demand via `codex_trace`; continue with `codex_whip` and `expected_whip_count` to guard against stale turns (`TURN_CHANGED`). |
| **5. Integrate & clean up** | Verify the real diff, integrate changes and call `codex_worktree_cleanup`. `DIRTY` checkouts (uncommitted or ignored files, unmerged commits, initialized submodules, or unsafe Git filters) and `ORPHAN` directories refuse removal by default and require explicit user authorization, the `whip_count` returned by the preceding check, and the single-use `confirmation` token (valid for 5 minutes) for `force: true` (the `read-only` sandbox ceiling forbids model-initiated forced cleanup). |

---

## Advanced Features & Configuration

- **Local images (`images`)**: Pass up to 8 local images on `codex_dispatch` or `codex_whip`, e.g. `[{"path":"artifacts/ui.png","detail":"high"}]`. Extensions, sizes (≤ 20 MiB) and magic bytes are validated before sending `localImage`; history retains metadata only.
- **Conversation blackboard (`forge_board`)**: Enabled by default when `session_id` is supplied (pass `enable_board: false` for standalone or negotiation-free slices). Worker threads use `board_read`, `board_post` and `board_pin` via `forge_board` (message `overseer` for blockers and a peer or `all` for routine handoffs); the main MCP server additionally provides `board_clear`.
- **Full orchestration rules**: See the built-in skill at [skills/codex-forge/SKILL.md](skills/codex-forge/SKILL.md).

### Environment Variables

| Environment variable | Purpose |
| :--- | :--- |
| `CODEX_FORGE_ALLOWED_ROOTS` | Absolute writable roots intersected with MCP roots (semicolon-separated on Windows, colon-separated elsewhere). |
| `CODEX_FORGE_USE_MEMORIES` | Memories are disabled by default; set to `1` to honor local Codex config. |
| `CODEX_FORGE_DISABLE_UPDATE_CHECK` | Set to `1` to disable GitHub release checks (private-repository 404 responses are silently cached for 6 hours). |
| `CODEX_FORGE_UI_HTML` | Path to a custom monitor HTML file (defaults to bundled `dist/monitor.html`). |
| `CODEX_BINARY_PATH` / `CODEX_HOME` | Override the Codex executable path or configuration directory. |

---

## Local Development & Verification

The source test commands below require **Node.js ≥ 22.18 (24 recommended)**. Run `npm ci` first to install development dependencies:

```sh
node scripts/build-ui.mjs
node --no-experimental-strip-types --test tests/*.test.mjs
node scripts/e2e-ui-browser.mjs --strict-overflow
```

Browser E2E checks require local Chromium, Chrome or Microsoft Edge (`BROWSER_PATH` can override executable detection).

---

## License & Attribution

Codex Forge was originally forked from [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex) under the [MIT License](LICENSE), preserving the original copyright notice. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party component and corpus licenses.
