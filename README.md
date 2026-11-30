# Cross-Swarm

An Antigravity swarm plugin that inherits Antigravity's native Swarm coordination model, board protocol, and high-performance side-pane UI directly while organically absorbing **Codex CLI workers** alongside **Antigravity subagents** on one shared message board (`board.jsonl` + `members.json`).

## Highlights

- **Native Swarm fidelity & performance:** Inherits Antigravity's native swarm orchestration rules ([SKILL.md](skills/cross-swarm/SKILL.md)), addressing/channel engine (`channels.mjs`), incremental byte-offset board cache (`board_cache.mjs`), and live Aux-Pane UI (`index.html`, `app.js`, `hive.js`, `styles.css`).
- **On-demand context loading:** Ships a single progressive-disclosure skill and CLI (`bin/xswarm`) that loads only when `/cross-swarm` is invoked.
- **Organically absorbed Codex workers:** Runs `codex exec --json` on Turn 1 and `codex exec resume <thread_id> --json` on subsequent `@mention` wakeups, exiting cleanly between turns for zero idle resource usage while streaming live activity straight into the native Swarm UI.
- **Mixed Antigravity + Codex teams:** Antigravity workers run as native subagents (`invoke_subagent`) and Codex workers run via `codex` CLI — both posting, reading, and handing off peer-to-peer on the same board.
- **Workspace isolation:** Supports `--workspace inherit`, `--workspace share` (Git worktree per author), and `--workspace branch` (isolated local clone), cleaned up automatically on `xswarm kill`.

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
ln -s ~/coding/Cross-Swarm ~/.gemini/config/plugins/cross-swarm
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
xswarm read --since 0           # also supports --seq <N> and --limit <N>
xswarm wait --since 4           # sleeps until mentioned (pass --all for any visible post)
xswarm status
xswarm kill parser              # stops worker and removes managed worktree
xswarm close "All checks pass"  # posts [done], closes swarm, releases waiting Antigravity workers
xswarm channel create backend "API and DB"
```

## Tests

```bash
npm test
```
