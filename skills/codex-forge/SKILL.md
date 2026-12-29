---
name: codex-forge
description: >-
  On-demand Codex Forge workflow for delegating coding, refactoring, debugging,
  testing, read-only code review, or co-design / second-opinion discussions to
  the official OpenAI Codex CLI via this plugin's MCP proxy and sidebar
  monitor. Trigger ONLY when the user explicitly asks to involve Codex (or an
  unambiguous alias for Codex in the current collaboration context) for work,
  review, co-design, follow-up/whip, opening the monitor panel, or changing
  Codex Forge Dragon-Speak—never for generic model discussion. If another Codex
  plugin is installed, prefer explicit Codex Forge or /codex-forge requests.
---

# Codex Forge Workflow

Use this skill only when the user explicitly asks to involve Codex (or an
unambiguous alias for Codex in the current collaboration context) to delegate
work, follow up on an existing Codex task, run a Codex-assisted review,
co-design or get a second opinion, open the Codex monitor panel, or change
Codex Forge Dragon-Speak. Keep generic model talk (e.g., "explain in GPT style",
"what do you think", or ambiguous casual mentions) in the current conversation.

Antigravity namespaces declared plugins as `<plugin-name>_<server-key>`.
Use only the `codex-forge_forge` tools for this workflow. When Codex Forge
and another Codex plugin are installed, prefer explicit `Codex Forge` or
`/codex-forge` triggers. Clarify ambiguous requests before dispatching.
Never substitute a similarly named tool from another plugin.

The plugin proxies the official native `codex app-server --stdio` runtime,
applies the user's saved
settings (initially `gpt-6.2-sol` with `high` reasoning effort), enforces the
sidebar sandbox ceiling on every turn, and streams live progress into the side
pane.

The plugin's MCP server key is `forge`. Respect the host's configured workspace
roots (`CODEX_FORGE_ALLOWED_ROOTS`) and memories policy (`CODEX_FORGE_USE_MEMORIES`).

## Mounted MCP Tools

- Pass `session_id` from the current Antigravity `Conversation ID` in `<user_information>` when opening the monitor, dispatching, listing jobs, or looking up an individual job. This scopes the monitor and job lookups to the current conversation.
- `open_codex_monitor` opens or refreshes the sidebar monitor (`Codex Forge`) bound to `session_id` and accepts optional `dragon_speak_level: "L0" | "L1" | "L2" | "L3"`.
  - Call `open_codex_monitor(session_id=<Conversation ID>)` before composing the first `codex_dispatch` prompt in a conversation. This binds the side pane and reads the current `dragon_speak` level. If the user requests live monitoring for a running job, call it with the same Conversation ID.
- `codex_dispatch`: Starts a new Codex thread and turn. Along with `prompt` and `session_id`, accepts `title`, `cwd`, `sandbox`, `model`, `reasoning_effort`, `service_tier`, `developer_instructions`, `wait_seconds`, `agent_name`, `worktree`, `preserve_subdir`, `expected_base_commit`, `images`, and `enable_board`.
  - `images`: optional array (max 8) of local PNG/JPEG/WebP/GIF paths or `{ path, detail?: "auto" | "low" | "high" | "original" }` objects (validated by extension, size ≤ 20 MiB, and magic bytes; supports absolute paths outside `cwd` such as UI screenshots).
  - Omit `model`, `reasoning_effort`, and `service_tier` unless the user asks for a one-off override (for `service_tier`, pass `standard`/`default`, `fast`/`priority`, `ultrafast`, or `auto`/`inherit`).
  - Pass `sandbox: "read-only"` for research, Code Review, or Co-Design / Second-Opinion requests.
  - **Prompt vs `developer_instructions`**: Put thread-wide role and behavioral invariants in `developer_instructions` (cannot be replaced by `codex_whip`); put turn-specific contracts in `prompt` (goal/decision, exact entry files & scope, non-goals, verification commands, and expected handoff summary).
  - **Blackboard (`enable_board`)**: The server enables the board by default when `session_id` is passed explicitly. Pass `enable_board: false` for standalone single-worker jobs (Track A, B, or C) and for static decoupled parallel slices whose contract is already frozen with no expected mid-flight negotiation (put the frozen contract in Git files or each `prompt` and skip `board_pin`). Enable `enable_board: true` when parallel workers need mid-flight Q&A, live cross-worktree contract updates, or multi-hop handoffs. For strict read-only jobs that need existing board contracts, keep `enable_board: false`, read the board yourself via `board_read`, and include the relevant excerpt in `prompt`.
- `codex_whip`: Sends a follow-up turn on an existing Codex thread (`job_id`, `session_id`, `prompt`, optional `expected_whip_count`, `images`, `model`, `reasoning_effort`, `service_tier`, `wait_seconds`), reapplies the current sandbox ceiling, increments the whip counter, and rejects stale feedback with `TURN_CHANGED` when `expected_whip_count` does not match.
- `codex_status`: Reads the job status, purified final Codex response (`final_answer` preferred), structured Git verification summary, and token/timing metadata. Supports `whip_count`, `response_offset`, `response_limit`, and `response_tail` for turn-scoped and paged reads (long replies >16,000 chars default to head + tail). Omit `job_id` to list jobs with optional pre-pagination `filter: "all" | "running" | "needs_cleanup" | "failed"` and `include_wait_command` (`wait_mode: "any" | "all"`).
- `codex_trace(job_id, ...)` reads timestamped execution events on demand. Supports `types: ["cmd", "patch", "tool", "search", "error"]`, `whip_count`, `tail: true`, `after_seq`, and legacy `offset`/`limit` (default 30, max 100) to inspect commands, exit codes, touched file paths, tool calls, and errors.
- `codex_abort`: Sends a native `turn/interrupt` signal to stop a running job.
- `codex_worktree_cleanup(job_id, session_id)` removes a terminal job's detached worktree under a repository-level lock. Call without force first. For `DIRTY` or `ORPHAN`, obtain explicit user authorization to discard changes or remove the orphaned worktree before retrying with `force: true`, the returned `whip_count` and the single-use `confirmation` token (valid for five minutes). Read-only mode forbids force.
- `board_pin(session_id, key, title, content)` publishes a shared contract. `board_read(session_id, since_seq?, limit?)` reads it and the message feed. `board_post(session_id, body, type?, to?, from?)` posts a message. `board_clear(session_id, target?, pin_keys?, message_seqs?, before_seq?)` clears all pins and messages (default), clears one section (`target: "pins" | "messages"`), or selectively unpins contracts (`pin_keys`) and deletes messages (`message_seqs` or `before_seq` while keeping `seq` monotonic). Every board call requires the current Conversation ID.

## Codex Forge Dragon-Speak (Optional L0–L3)

- When the user explicitly asks in chat to enable, change, or turn off Dragon-Speak (e.g., "把龙语调到 L2" or "关回 L0"), call `open_codex_monitor(session_id=<Conversation ID>, dragon_speak_level=<level>)` to save the level and sync the sidebar pill immediately.
- Follow `[dragon_speak: L1]`, `[dragon_speak: L2]`, or `[dragon_speak: L3]` appended by the Codex Forge server only when writing Codex Forge → Codex `codex_dispatch.prompt`, `codex_whip.prompt`, or `board_post.body`.
- Apply the level to openings, intent, review judgments, and rework feedback. Keep user-facing main chat in its usual tone.
- Keep file paths, identifiers, commands, constraints, and acceptance criteria precise. Write code, comments, docs, commit messages, and `developer_instructions` in ordinary engineering language.
- A keepalive reuses that level's existing directive. On `[dragon_speak: L0]` or when the note is absent, immediately use plain, direct engineering prose.
- If `codex_dispatch`, `codex_whip`, or `board_post` returns `dragon_speak_sync_required`, nothing was dispatched or posted yet. Immediately rewrite the `prompt` or `body` using the returned directive (or plain engineering prose for `L0`) and retry once in the same turn.

## Parallel Delegation

Each Codex plugin tracks active worktree leases in its own namespace. Never reuse a detached worktree managed by another plugin as `cwd`. Separate worktrees from the same normal Git repository can run in parallel.

1. Identify independent slices of work. When using the blackboard (`enable_board: true`), use `board_pin` with the current `session_id` to record interface contracts, file ownership, and the checks each worker should run. For static decoupled slices with a frozen contract and no expected mid-flight negotiation, skip `board_pin`, pass `enable_board: false`, and place the contract in Git files or each worker's `prompt`.
2. Dispatch each slice with the same `session_id`, a distinct `agent_name`, and `wait_seconds: 0`. Set `worktree: true` for concurrent Git writers (and include Track B #2's pre-edit hard-isolation guard in each writer's `prompt` whenever isolation is a hard requirement). Each writer starts at the repository's committed `HEAD` in a detached worktree. Include any required uncommitted context in the task specification. Read-only jobs and non-Git directories skip worktree creation.
3. When using the blackboard, tell each worker to read the pinned contracts, post `question` or `blocker` with `to: "overseer"` only when mid-turn attention from the `overseer` role is needed (or an urgent handoff that must wake an idle peer before turn end), and post routine ready-for-review `handoff` messages with `to: "all"` or the target peer role so `wait-job.mjs` waits for `completed` instead of firing premature `board_alert` wakeups. After posting a `question` or `blocker`, allow at most one bounded short wait plus a `board_read` re-check for an imminent contract update—forbid unbounded polling; if human input is required or no update arrives, end the turn and yield for `codex_whip`. The thread's `forge_board` tools use its locked conversation and role. Use raw role names such as `backend` and `overseer` as `to` values. The sidebar displays these as mentions. `enable_board` defaults to true when `session_id` is supplied explicitly.
4. Wait on all current turns in one command. Use `--mode any` to review whichever finishes first or `--mode all` for a shared checkpoint.

   ```text
   node <waiter-path> --data-dir <data-dir> --jobs cx_backend:0,cx_frontend:0 --mode any
   ```

   Reuse the waiter path and data directory from the dispatch response. Append `--board-session <conversation-id> --board-since <seq>` to wake for a newer message to `overseer`, a question, or a blocker. On `trigger: "board_alert"`, read the board, handle the alert, and advance the cursor past the last message handled. When paging an incremental read, advance from the last returned message's `seq`.

   Copy `--keepalive-until` from the dispatch response when present. On exit 0 with `{"keepalive":1}`, immediately rerun the same `wait-job.mjs` command with the latest `--board-since` and original `--keepalive-until`. Send no user-facing text and do not call `codex_status`.
5. A board post is asynchronous and `board_pin` updates are visible only to workers that re-read the board (never pushed to running turns). To wake an idle `@agent` worker—including concurrent workers that finished against an older pin—use `codex_whip` with its `job_id` and the same `session_id`, telling it which message or pin to read. Cap automated handoffs at two hops by default and three at most. At the cap, handle the work directly or report the blocker.
6. Inspect each worktree's changes, integrate them into the original repository, and verify the combined result. After merging, call `codex_worktree_cleanup` for each job. The server serializes cleanup per repository. Check each result and report any remaining worktrees and why cleanup failed.

## Wait for Completion

1. If `codex_dispatch` or `codex_whip` returns `status: running`, copy the complete `node .../scripts/wait-job.mjs --data-dir ... --job ... --whip ...` command from the reply. The whip number selects the current turn's completion signal. High-effort turns (`max` / `ultra` / `persistent`) auto-include `--timeout 3600` on integrated backends (append `--timeout 3600` manually if a legacy backend omits it).
2. Run the command in the background with Antigravity's `run_command`, using `WaitMsBeforeAsync=500` and `NotificationTimeoutSeconds=600`.
3. While waiting, continue independent work if available. Otherwise stop calling tools and await the reactive completion notification. Do not poll job status.
4. On exit 0 with `{"keepalive":1}`, send no user-facing text and do not call `codex_status`. Immediately rerun the exact same `wait-job.mjs` command as in step 2.
5. After the waiter reports a terminal status, call `codex_status(job_id, session_id, whip_count?)` once to read the final result. If a long reply is truncated (`truncated: true`), page the omitted section via `codex_status(..., response_offset, response_limit)` or `response_tail: true` (or fall back to `<data-dir>/jobs.json` on legacy backends) rather than guessing omitted sections. If the waiter exits with code 2, check the job once and start a new waiter if it is still running. On exit 1, inspect the waiter error and check `codex_status` once before retrying with corrected arguments.

## Choose the Right Track

- **Track A** (read-only): audit existing code, diffs, bugs, or runtime behavior.
- **Track B** (writable): execute user-authorized edits with independent verification.
- **Track C** (read-only peer): evaluate undecided proposals, architecture, workflows, rules, or retrospectives.
- Handle trivial, user-requested edits directly unless the user explicitly requests Codex involvement; never make unrequested edits or auto-escalate an exploratory, review, or co-design request into Track B writes without explicit user authorization.

### Track A: Read-Only Code Review / Investigation
1. Frame the review scope clearly (`cwd`, exact files to inspect, focus areas, and explicit instruction NOT to modify files).
2. Call `codex_dispatch` with `sandbox: "read-only"` and `enable_board: false` (see Mounted MCP Tools).
3. If the job is still running, use the completion waiter above.
4. Verify key findings yourself against the code, then present a concise prioritized summary to the user. **Stop here unless the user asks you to fix the findings.**

### Track B: Implementation / Refactoring / Bug Fixing
1. **Frame before dispatching**: Read the relevant files yourself first and write a crisp task contract (Goal, exact Scope/Entry Files, Non-Goals/Out-of-Scope, Constraints, Verification commands, and expected handoff summary of touched files, executed checks, and remaining risks). Put thread-wide invariants in `developer_instructions`.
2. **Dispatch (and Worktree Preflight when isolating writes)**: Call `codex_dispatch` with a clear `title`, absolute `cwd`, and `enable_board: false` for standalone single-worker jobs. If using `worktree: true`:
   - Run preflight first (`git rev-parse --show-toplevel` for `<origin_repo_root>` and `git rev-parse --verify HEAD`); pass `expected_base_commit` when pinning parallel slices to the same `HEAD`, pass `preserve_subdir: true` when you want subdirectory `cwd` preserved as `executionCwd` inside the checkout (otherwise specify repo-relative paths), include any required uncommitted context in `prompt`, and do not ask Codex to `git add`/`git commit` inside a `workspace-write` worktree (`.git/worktrees/...` lies outside `writableRoots`).
   - **Hard-isolation guard** — Explicit `worktree: true` fails closed on Git detection errors or timeouts. A verified non-Git directory can still skip checkout. For defense in depth, when isolation is required, include a short pre-edit check in `prompt` to confirm the actual `cwd` is outside `<origin_repo_root>`, is a linked worktree sharing its Git common directory (`--git-dir` differs from `--git-common-dir`), and has the expected `HEAD`. Stop without editing if uncertain. Never ask for the not-yet-generated `job_id` in the initial `prompt`.
   - If the job is still running, use the completion waiter above.
3. **Independent Verification**: Never blindly trust Codex's self-report. Inspect `git status` plus diff against the task base (`worktreeBase` / `HEAD`) inside the actual working directory or worktree (bare `git diff` misses staged, untracked, and committed changes), read modified files, and run tests/build/lint yourself. Use `codex_trace` on demand when self-reports conflict with evidence or to diagnose errors/exit codes—not as sole proof of correctness.
4. **Bounded Whip Loop**: If verification finds bugs, missing edge cases, or failing tests, call `codex_whip(job_id, session_id, prompt)` with **delta evidence only** (exact file/line issues, error output, acceptance criteria—do not re-paste the whole original spec). Use the completion waiter for each round that runs in the background.
   - **Stop-loss**: At most **2–3 rework rounds** (`whip_count <= 3`). If still stuck after 3 rounds, stop whipping and either take over directly or report the blocker to the user.
5. **Integrate, Clean Up, and Handoff**: For `worktree: true` jobs, verify inside the worktree first, then integrate approved changes into `<origin_repo_root>` (or present the diff for user merge approval if requested; prefer ancestry-preserving merges when worktree commits exist so normal cleanup succeeds) and re-verify on the target repo. Call `codex_worktree_cleanup(job_id, session_id)` afterward; if cleanup refuses, retain the worktree and report why. Follow the force authorization and token requirements above. Summarize what changed, whip rounds used, verification results, and cleanup status.

### Track C: Co-Design / Second Opinion (Read-Only Peer Discussion)
Use when iterating on architecture, proposals, workflows, rules, or post-experiment retrospectives where Codex should act as an equal critical peer rather than an executor.

1. **Frame neutral problem context (strict read-only)**:
   - Provide `cwd`, exact reference files to inspect, the decision to make, current draft or candidate options, hard constraints, and 2–4 concrete open questions. Only note file versions/commits when concurrent edits, uncommitted drafts, or mismatched citations make snapshot alignment necessary.
   - Pass `sandbox: "read-only"` and `enable_board: false` (see Mounted MCP Tools; if existing board contracts are needed, read them yourself via `board_read` and include the excerpt in `prompt`). Explicitly instruct Codex NOT to modify any files.
   - Use `developer_instructions` for thread-wide peer-reviewer rules (since `codex_whip` cannot replace them): act as an equal critical peer, separate verified evidence from inference, challenge hidden assumptions and failure modes, avoid polite filler, and explicitly allow concluding that the proposal has no substantive flaw.
2. **Response format**:
   - For complex first-round reviews, request four sections (allowing empty sections to be omitted): (a) **Keep / Agreements** (brief), (b) **Challenges & Blind Spots** (prioritized, with concrete failure scenarios), (c) **Proposed Alternatives / Concrete Edits** (with trade-offs), and (d) **Open Questions / Verification Needed**.
   - For narrow single-point questions or follow-up `codex_whip` turns, drop the four-section template and ask for direct delta responses.
3. **Verify, Critically Audit, and Run Bounded Autonomous Debate**:
   - Use the completion waiter if running asynchronously, then read the final reply via `codex_status` (use `codex_trace` when verifying commands, tool calls, or discrepancies).
   - Verify any codebase, config, or file claims Codex makes against the actual files.
   - **Anti-sycophancy audit**: Never rubber-stamp Codex's judgment just because it cited code, nor reject for theater. For any recommendation that would change the decision, check hard constraints and evidence first, then weigh marginal benefit against added complexity or context cost versus status quo / minimal alternatives.
   - **Autonomous multi-round convergence**: You may debate Codex before reporting to the user to narrow disagreements into clear decisions. Consensus is neither required for handoff nor a reason to burn another turn.
     - Continue with `codex_whip` ONLY when ALL three hold: (1) remaining disagreement changes the recommendation or touches a hard constraint, (2) a specific question can advance via new evidence, a checkable counterexample, or a concrete alternative, and (3) the prompt carries only the delta—disputed points, new evidence, and what outcome would change which recommendation.
     - Default to at most **1 follow-up turn** (`whip_count <= 1`); hard cap **2 follow-up turns** (`whip_count <= 2`, only if round 1 surfaced decision-changing evidence leaving one concrete issue).
     - **Early stop**: Stop immediately and hand off when disagreement reduces to user style/risk preference, needs new authorization or unavailable evidence, repeats prior arguments, or yields a bloated "keep both rules" compromise (prefer the simpler viable option absent evidence).
4. **Minimal Audit-Trail Handoff & Authorization Gate**:
   - Deliver a concise synthesis (never dump raw transcripts or disguise unresolved splits as consensus): (a) one-line current recommendation and decisive rationale, (b) 1–3 substantive disagreements and their disposition (adopted / rejected / kept open, with reasons and trade-offs), and (c) decisions needed from the user (plus stop reason if halted by cap, preference split, or missing evidence).
   - **Separate design approval from implementation authorization**: Do NOT modify files when the user merely approves a direction or concept. Only transition to Track B (or direct edits) after explicit authorization to apply changes.
