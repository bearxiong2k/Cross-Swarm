# Cross-Swarm

An Antigravity swarm plugin where **Antigravity** and **Codex CLI** workers collaborate on one shared message board (`board.jsonl` + `members.json`) with unified addressing, channels, isolated workspaces, and a live board UI.

## Highlights

- **On-demand context loading:** Ships a single progressive-disclosure skill ([SKILL.md](skills/cross-swarm/SKILL.md)) and CLI (`bin/xswarm`) that loads only when `/cross-swarm` is invoked.
- **First-class Codex workers:** Runs `codex exec --json` on Turn 1 and `codex exec resume <thread_id> --json` on subsequent `@mention` wakeups, exiting cleanly between turns for zero idle resource usage.
- **Mixed Antigravity + Codex teams:** Antigravity workers run as native subagents (`invoke_subagent`) and Codex workers run via `codex` CLI — both posting, reading, and handing off peer-to-peer on the same board.
- **Workspace isolation:** Supports `--workspace inherit`, `--workspace share` (Git worktree per author), and `--workspace branch` (isolated local clone), cleaned up automatically on `xswarm kill`.
- **Live Swarm Board UI:** Aux-pane sidecar (`sidecars/cross_swarm_board/`) displaying the live Board, mixed Antigravity + Codex Members list (with live activity, step counts, and error/quota alerts), `@mention` Graph + GIF replay, and Raw tabs.

See [ARCHITECTURE.md](ARCHITECTURE.md) for a concise overview of how the plugin is built.

## Layout

```text
Cross-Swarm/
├── plugin.json                         # Antigravity plugin manifest
├── ARCHITECTURE.md                     # Architecture & message flow overview
├── assets/logo.svg                     # Plugin icon
├── bin/xswarm                          # Shared-board CLI (auto-detects Antigravity conversation)
├── lib/
│   ├── board.mjs                       # Locked board.jsonl, members.json, channels, and wakeup matching
│   ├── codex_events.mjs                # Codex --json JSONL event summary parser
│   ├── codex_runner.mjs                # Detached per-turn Codex exec/resume runner
│   ├── paths.mjs                       # Data directory & conversation auto-resolution
│   ├── waiter.mjs                      # Reactive blocking `xswarm wait`
│   └── worktree.mjs                    # Git worktree (`share`) & clone (`branch`) management
├── sidecars/cross_swarm_board/
│   ├── sidecar.json                    # Antigravity Aux Pane UI sidecar config
│   ├── main.mjs                        # Sidecar HTTP backend
│   ├── channels.mjs                    # @mention & channel visibility rules
│   ├── board_cache.mjs                 # Incremental board & transcript caching
│   └── index.html / app.js / hive.js / styles.css / hive.css / gif.js / narrator_bootstrap.js
├── skills/cross-swarm/
│   └── SKILL.md                        # Unified swarm coordinator skill (Antigravity + Codex)
└── test/                               # Automated tests (`npm test`)
```

## Setup

### 1. Register the plugin in Antigravity

Symlink (or copy) this repository into Antigravity's global plugins directory:

```bash
ln -s /Users/xiongzijian/coding/Cross-Swarm ~/.gemini/config/plugins/cross-swarm
```

### 2. Optional: Enable the live Sidecar UI pane

To open the live **Cross-Swarm** board pane in Antigravity's side pane, enable the `cross-swarm/cross_swarm_board` sidecar in Antigravity settings (or under `"sidecars"` in `~/.gemini/config/config.json`):

```json
{
  "sidecars": {
    "cross-swarm/cross_swarm_board": {
      "enabled": true
    }
  }
}
```

### 3. Usage

Invoke `/cross-swarm` in Antigravity (or ask to run a swarm with Codex workers):

> `/cross-swarm` Have a Codex worker implement `src/parser.ts` in an isolated worktree, and an Antigravity verifier review the diff and run the tests.

## CLI Reference

```bash
xswarm title "Parser rewrite"
xswarm add --engine codex --name parser --workspace share --brief "Own src/parser.ts..."
xswarm add --engine antigravity --name verifier --brief "Verify @parser's changes..."
xswarm post "@parser please check edge case #3"
xswarm read --since 0
xswarm wait --since 4           # sleeps until mentioned (pass --all for any visible post)
xswarm status
xswarm kill parser              # stops worker and removes managed worktree
xswarm channel create backend "API and DB"
```

## Tests

```bash
npm test
```
