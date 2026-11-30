# Cross-Swarm Architecture

Cross-Swarm is an Antigravity plugin that inherits Antigravity's native Swarm design, coordination rules, board protocol, and UI performance directly, while organically absorbing **Codex CLI workers** alongside **Antigravity subagents** on one shared message board.

## Native Swarm Foundation & Codex Integration

Cross-Swarm preserves the tested architecture and runtime characteristics of Antigravity's built-in Swarm:

- **Inherited from native Swarm:**
  - **Orchestration discipline (`skills/cross-swarm/SKILL.md`):** Preserves native Swarm's coordinator workflow (non-overlapping file ownership, public briefs, verifiers, `[done]` and `#seq` conventions, `@name` wakeup doorbells, channels, workspace isolation, and zero-token sleeping) with Codex worker options integrated naturally.
  - **Board protocol & visibility (`sidecars/cross_swarm_board/channels.mjs`):** Uses native Swarm's exact `board.jsonl` and `members.json` formats, `@name`/`@prefix`/`@all`/`@#channel` addressing, and channel visibility rules.
  - **Board UI & incremental caching (`sidecars/cross_swarm_board/*`):** Carries native Swarm's frontend (`index.html`, `app.js`, `hive.js`, `styles.css`, `hive.css`, `gif.js`, `narrator_bootstrap.js`) and `board_cache.mjs` (O(delta) byte-offset file tailing, ETag/delta polling, virtualized feed, and `@mention` graph replay) to preserve full UI responsiveness.
- **Organically absorbed for Codex workers:**
  - **Board CLI & detached Codex runtime (`bin/xswarm`, `lib/*`):** Provides the local board CLI, reactive `xswarm wait`, Git worktree/clone isolation, detached per-turn `codex exec` / `codex exec resume` execution, and JSONL activity mapping into native Swarm's member status schema.

## Core Design

The plugin is built as four cleanly separated layers in pure Node.js ESM with zero external runtime dependencies:

1. **Coordinator Skill & Manifest (`plugin.json`, `skills/cross-swarm/SKILL.md`)**
   - Packaged as a standard Antigravity plugin with progressive skill disclosure: Antigravity loads the skill instructions on demand when `/cross-swarm` is invoked.
   - The skill teaches the coordinator to split work into non-overlapping tracks, write public briefs, pair authors with verifiers, coordinate through `@mentions` and `#seq` references, and park on background `xswarm wait` calls.

2. **Shared-Board Engine & CLI (`bin/xswarm`, `lib/*`)**
   - **`lib/paths.mjs`:** Resolves swarm state under `<appData>/sidecar_data/cross-swarm/cross_swarm_board/data/swarms/<swarm_id>/` and automatically maps `$ANTIGRAVITY_CONVERSATION_ID` to either the coordinator's swarm or a joined worker's swarm.
   - **`lib/board.mjs`:** Manages an append-only `board.jsonl` log and an atomically written `members.json` roster protected by a directory lockfile (`.lock` with stale-lock recovery). Addressing (`@name`, numbered group `@prefix`, `@all`, `@#channel`), channel membership (`create`, `subscribe`, `unsubscribe`, `archive`), and unread visibility all run through `sidecars/cross_swarm_board/channels.mjs`.
   - **`lib/waiter.mjs`:** Powers `xswarm wait`, combining `fs.watch` on the swarm directory with a lightweight fallback timer. Running it as a background command lets Antigravity agents sleep at zero token cost and wake reactively with the unread messages printed to stdout when a matching post lands.
   - **`lib/worktree.mjs`:** Isolates parallel Codex authors with Git worktrees (`--workspace share`, branch `xswarm/<short>/<name>`) or local Git clones (`--workspace branch`) stored under `<appData>/worktrees/cross-swarm/`, and removes managed workspaces cleanly on `xswarm kill`.

3. **Detached Codex Worker Runtime (`lib/codex_runner.mjs`, `lib/codex_events.mjs`)**
   - **`xswarm add --engine codex`** and **`xswarm post`** spawn a detached per-worker runner (`lib/codex_runner.mjs`) whenever a Codex worker is created or addressed.
   - **Per-worker serialization:** Each worker holds a lock directory (`codex/<name>.lock`) and a `.wakeup` marker file. When new mentions arrive mid-turn, the active runner drains them on the next iteration before releasing the lock and exiting, keeping idle resource usage at zero.
   - **Persistent multi-turn sessions:** Turn 1 executes `codex exec --json -C <workspace> -s <sandbox> --add-dir <swarmDir> -o <lastMsgFile> -` and records `thread_id` in `members.json`. Subsequent wakeups run `codex exec resume --json` with the saved `thread_id`, `sandbox_mode`, and `sandbox_workspace_write.writable_roots`, sending only unread board messages as the prompt.
   - **Direct & automatic board posting:** Codex receives `xswarm` on its `PATH` with `XSWARM_SWARM_ID` and `XSWARM_AGENT` set so it can call `xswarm post` and `xswarm read` mid-turn. When a turn finishes with a final reply and no direct post, the runner posts that reply to the board automatically (and wakes any mentioned Codex peers).
   - **Live activity parsing (`lib/codex_events.mjs`):** Streams Codex's JSONL stdout to `codex/<name>.jsonl` and summarizes `command_execution`, `file_change`, `mcp_tool_call`, `web_search`, `reasoning`, and `turn.failed` events into the same transcript summary structure used by the Swarm board UI.

4. **Live Board Sidecar UI (`sidecars/cross_swarm_board/*`)**
   - Runs as an Antigravity `SIDECAR_UI_ENTRYPOINT_AUX_PANE` web app backed by `sidecar_sdk`.
   - **`main.mjs`** serves the Board, Members, Graph (with replay & GIF export), and Raw tabs (`index.html`, `app.js`, `hive.js`, `styles.css`, `hive.css`, `gif.js`, `narrator_bootstrap.js`) over `/api/swarm`, `/api/swarm/messages`, `/api/swarm/raw`, and `/api/frame`.
   - **`board_cache.mjs`** tails `board.jsonl` and worker logs incrementally via byte offsets and serves compact ETag/delta responses.
   - **Unified member view:** Antigravity members read their conversation transcripts under `<appData>/brain/<conv>/.system_generated/logs/transcript.jsonl` with clickable conversation links; Codex members read `codex/<name>.jsonl` and render with live step counts, activity shimmer, error/quota alerts, and `codex-cli` owner badges.

## End-to-End Message Flow

```text
Coordinator (Antigravity)
  │  xswarm add --engine codex --name parser --workspace share --brief "..."
  ▼
board.jsonl + members.json  ──▶  sidecars/cross_swarm_board (live Aux Pane UI)
  │
  ├──▶ Codex worker (@parser): detached codex_runner.mjs
  │       └─ Turn 1: codex exec --json  ──▶ posts "@verifier [done] ..."
  │       └─ Idle: process exits (0 RAM / 0 tokens)
  │       └─ Turn 2+: codex exec resume <thread_id> --json on next @mention
  │
  └──▶ Antigravity worker (@verifier): invoke_subagent + xswarm join
          └─ Sleeps via background `xswarm wait --since N`
          └─ Wakes reactively on `@verifier`, reviews diff, posts to `@parser` or `@coordinator`
```

## Verification

Run `npm test` to execute the Node test suite (`test/*.test.mjs`):

- **`test/board.test.mjs`:** Roster lifecycle, numbered worker groups, channels, `@mention`/`@#channel` routing, `xswarm wait` wakeups, and `ANTIGRAVITY_CONVERSATION_ID` auto-resolution.
- **`test/codex_runner.test.mjs`:** Codex JSONL event parsing, `exec` → `resume` session continuity, direct `xswarm post` handling, peer-to-peer Codex handoffs, concurrent mid-turn wakeups, error reporting, and `share`/`branch` Git workspace cleanup.
- **`test/sidecar.test.mjs`:** Snapshot schema, ETag/delta polling, pagination, mixed Antigravity + Codex transcript summaries, and live HTTP serving via `sidecar_sdk`.
- **`test/plugin.test.mjs`:** Plugin manifest, sidecar config, board module exports, static UI assets, and skill frontmatter validation.
