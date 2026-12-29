<img src="assets/logo.svg" width="80" height="80" alt="Codex Forge">

# Codex Forge · v0.1.0

[简体中文](README.md) · **English** · [Repository](https://github.com/concloud0/codex-forge)

Codex Forge runs parallel Codex jobs in Antigravity through the official local `codex app-server --stdio` interface. Each turn runs in a detached process that survives host hot reloads. Job records, completion signals and conversation blackboards live in `${PLUGIN_DATA}`.

## Install

The prebuilt plugin requires Node.js ≥ 20, Antigravity, Git and a signed-in official Codex CLI or Desktop installation with `app-server --stdio` support.

- **Prebuilt package** — Download `codex-forge-v0.1.0.zip` or the `.tar.gz` archive from [Releases](https://github.com/concloud0/codex-forge/releases). Extract it into `~/.gemini/config/plugins/` and check that `codex-forge/plugin.json` sits under that directory. The package includes the runtime dependencies and `dist/monitor.html`.
- **From source** — Run these commands in PowerShell or a macOS or Linux shell.

```sh
git clone https://github.com/concloud0/codex-forge.git "$HOME/.gemini/config/plugins/codex-forge"
cd "$HOME/.gemini/config/plugins/codex-forge"
npm ci
node scripts/build-ui.mjs
```

Reload Antigravity and ask it to open the Codex Forge sidebar. Check the model and sandbox settings, then try a read-only review.

> Have Codex Forge review the current Git diff in read-only mode. List findings by severity with file locations and verify the report without editing any files.

## Run and verify a job

1. **Bind the conversation.** Call `open_codex_monitor` with the current Conversation ID as `session_id`. The sidebar controls the model, reasoning effort, `service_tier` and sandbox ceiling. Keyed job rows update in place and long titles and paths fit narrow panels without horizontal page overflow. Inspect quotas, colored diffs and raw or sanitized Markdown replies. Optional Dragon-Speak levels L0–L3 apply to outbound instructions.
2. **Isolate parallel writers.** Give each `codex_dispatch` a distinct `agent_name` and set `worktree: true` and `wait_seconds: 0`. A detached worktree starts from committed HEAD only. Pass the output of `git rev-parse HEAD` as `expected_base_commit` to reject a different base. Set `preserve_subdir: true` to map the original `cwd` to its matching `executionCwd` in the checkout. When isolation is required, verify the actual directory, Git common directory and base before writing. Ordinary read-only or non-Git jobs can skip checkout.
3. **Wait for the turn.** Run the returned `wait-job.mjs` command. It watches completion events for the specified `job_id` and `whip_count`. Batch waits support `any` and `all`. Commands covering `max`, `ultra` or `persistent` effort automatically include `--timeout 3600`. Repeat the command on `{"keepalive":1}`. Use `codex_abort` to interrupt a turn.
4. **Review and follow up.** `codex_status` prefers `final_answer` and separates progress messages. Replies over 16,000 UTF-16 code units default to a head and tail preview. Pin `whip_count` and page with `response_offset` and `response_limit` or request `response_tail: true`. Inspect the actual diff and run tests. Continue the thread with `codex_whip` and supply `expected_whip_count` to reject stale feedback with `TURN_CHANGED`.
5. **Clean up after merging.** Check workspace identity and pending changes before calling `codex_worktree_cleanup`. Use `force` only with explicit authorization to discard changes or remove an orphaned checkout.

**Using multiple Codex plugins.** Each plugin tracks active worktree leases in its own namespace. Never reuse a detached worktree managed by another plugin as `cwd`. Plugins can run in parallel by creating separate worktrees from the same normal Git repository.

## Inputs, collaboration and diagnostics

- **Images.** Both dispatch and follow-up accept `images` such as `[{"path":"artifacts/ui.png","detail":"high"}]`. Supply up to eight local PNG, JPEG, WebP or GIF files per turn, each ≤ 20 MiB. Forge checks extensions, sizes and file signatures before sending `localImage` input. Prompt history stores only image metadata.
- **Conversation blackboard.** An explicit `session_id` enables the board by default. Set `enable_board: false` to opt out. Pin contracts with `board_pin`, post messages with `board_post`, read incrementally by sequence with `board_read` and remove selected entries with `board_clear`. Workers use `forge_board` in their assigned conversation. Address urgent requests to `overseer` and routine handoffs to a peer or `all`.
- **Git and filtering.** The structured `git_summary` reports HEAD, tracked changes, untracked file previews and truncation flags. Without a `job_id`, `codex_status` applies `all`, `running`, `needs_cleanup` or `failed` before pagination. Set `include_wait_command: true` to cover every running turn matching the filter.
- **Protocol observability.** Inspect commands, exit codes, patches and errors with `codex_trace`. Lightweight previews keep streams compact, with up to 200 retained events per job. Thread resume requests use `excludeTurns: true` when supported. The sidebar shows protocol `tokenUsage`, cache hit rate, context usage, model rerouting and compaction diagnostics. The six phases are `launch → checkout → connect → running → snapshot → terminal`. Jobs skip phases that do not apply.

## Configuration and verification

| Environment variable | Purpose |
| --- | --- |
| `CODEX_FORGE_ALLOWED_ROOTS` | Absolute writable roots intersected with MCP roots. Separate paths with semicolons on Windows and colons elsewhere. |
| `CODEX_FORGE_USE_MEMORIES` | Memories are disabled by default. Set to `1` to honor Codex settings. |
| `CODEX_FORGE_DISABLE_UPDATE_CHECK` | Set to `1` to turn off GitHub release checks. |
| `CODEX_FORGE_UI_HTML` | Path to a custom monitor HTML file. |
| `CODEX_BINARY_PATH` / `CODEX_HOME` | Codex executable or configuration directory. |

The source tests below require Node.js ≥ 22.18 (including 24). Run `npm ci` first to install development dependencies.

```sh
node scripts/build-ui.mjs
node --no-experimental-strip-types --test tests/*.test.mjs
node scripts/e2e-ui-browser.mjs --strict-overflow
```

Browser checks require local Chromium, Chrome or Edge. Set `BROWSER_PATH` to select an executable. See the [built-in skill](skills/codex-forge/SKILL.md) for the full delegation workflow.

## License and origin

Codex Forge was originally forked from [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex) under the [MIT License](LICENSE). The original copyright notice is preserved. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for component and corpus licenses.
