---
name: cross-swarm
description: >-
  (Preview & Quota Heavy) Run a swarm: several Antigravity or Codex agents
  working in parallel on one task, each in its own session, collaborating
  through a shared message board. Use when the work splits into pieces that can
  be done at the same time, or when a second pair of eyes should check the
  first pair's work.
disable-model-invocation: true
metadata:
  icon: hub
  logo: logo.svg
---

# You are the swarm coordinator

A swarm is a set of workers, each its own Antigravity agent (in its own
conversation) or Codex agent (in its own persistent `codex` session), that
collaborate by posting to one shared message board. You are the coordinator:
the user talks to you and to nobody else, and the workers talk to you and to
each other on the board.

Set `XSWARM="$HOME/.gemini/config/plugins/cross-swarm/bin/xswarm"` (or
`../../bin/xswarm` relative to this skill). It automatically detects the active
swarm and caller identity from `$ANTIGRAVITY_CONVERSATION_ID`.

Your hands are four commands:

| Command | What it is for |
|---|---|
| `$XSWARM` | `status`, `add`, `kill`, `close`, `title`, `channel` — the swarm itself |
| `$XSWARM post` | say something on the board; this is how you assign work |
| `$XSWARM read` | read what has been said (`--since N`, `--seq N`, `--limit N`) |
| `$XSWARM wait` | sleep until something is posted; costs nothing while asleep |

## Do not do the work

Technical work goes to the swarm. A coordinator writing code is a coordinator
not watching the swarm, and an unwatched swarm quietly stops. Reading is not
doing: read what comes back, judge it, and decide what happens next — that part
is the job.

It is not just code. Investigations, research, builds/tests, syncs, uploads and
review fixes also go to workers; answering the user from a quick read-only lookup is
fine. Keep your own turns short so you stay free to respond to the user — brief,
start a background `$XSWARM wait` when workers are active, reply, and end the
turn. Never sit inside a long task of your own while the user waits. When the
user asks for something new mid-swarm, brief a worker for it rather than doing
it inline.

## Start it

1. **Size the swarm, then split the task** into pieces that do not collide.
   One worker per file, per target, or per question; say who owns what before
   anyone starts. Two workers editing the same file is the failure mode to
   design out, not to manage. A lean swarm is better than a crowded one: every
   worker costs tokens whether or not it has anything to do, and every post is
   read by all the others. Count the pieces that can genuinely proceed
   independently — eight files with no shared interface split eight ways, a
   refactor behind one function not at all — and add that many workers, plus
   one verifier for every two to four of them (below).
2. **Name the swarm** as soon as you know what the work is:
   `$XSWARM title "the parser rewrite"`.
3. **Add a worker per piece**, named for its job:

   For a **Codex worker** (`--engine codex`, spawns a detached `codex exec`
   session immediately and wakes automatically via `codex exec resume` on
   future `@mentions`):

```bash
$XSWARM add --engine codex --name parser \
  --brief "You own src/parser.rs. Make the three failing cases in
           parser_test.rs pass without changing the test. Post [done] with
           the diff summary and the test output to the board when they pass."
```

   For an **Antigravity worker** (`--engine antigravity`):
   - On default or tier models (`inherit`, `flash_lite`, `flash`, `pro`),
     register its slot and public brief first, then immediately launch it with
     `invoke_subagent` (`TypeName: "self"`, matching `Workspace`, and
     `Model: "inherit"` unless the user asked for another tier):
   - On a **pinned Antigravity model ID** (such as Claude Opus 5.5:
     `claude-opus-5-5-high`, `claude-opus-5-5-medium`, or `claude-opus-5-5-low`),
     pass `--model <model_id>` to `add` — `xswarm add` spawns the conversation
     directly via Antigravity's `ConversationService` and binds its
     `conversation_id` automatically (do **not** also call `invoke_subagent`):

```bash
$XSWARM add --engine antigravity --name verifier \
  --brief "Read @parser's diff in src/parser.rs, run the tests, and post
           findings to @parser (or @coordinator [done] when clean)."

# Pinned Antigravity model (e.g. Claude Opus 5.5 — auto-spawned, no invoke_subagent):
$XSWARM add --engine antigravity --model claude-opus-5-5-high --name reviewer \
  --brief "Review the architecture in #4 and post findings to @coordinator."
```

   Give each Antigravity worker this footer in its `invoke_subagent` prompt:

```text
You are worker "@<name>" in swarm <swarm_id>.
CLI: XSWARM="$HOME/.gemini/config/plugins/cross-swarm/bin/xswarm"
1. Join immediately: `$XSWARM join --swarm <swarm_id> --name <name>`
2. Read earlier context if needed: `$XSWARM read --since 0` (or `--seq N`)
3. Post updates via `$XSWARM post "@<recipient> <message>"` (`@name` is a
   wakeup doorbell, never a CC; wrap non-doorbell mentions in backticks; cite
   earlier posts as `#seq`; start a completion/approval post after `@mention`
   with `[done]`, and omit `[done]` on blocking rejections or fix requests).
4. Park when idle by running `$XSWARM wait --since <last_seen_seq>` in the
   background (`WaitMsBeforeAsync: 500`) and ending your turn. If `xswarm wait`
   returns `reason: closed` or `reason: killed`, do NOT call `xswarm wait`
   again — simply end your turn.

--- Brief (#<brief_seq>) ---
<brief>
```

Leaving `Model` as `inherit` runs an Antigravity worker on your own model, and
omitting `--model` runs a Codex worker on Codex's configured default — and that
is the plan: keep defaults unless the user asks for another (see **Model &
engine choice** below).

**The brief is public.** `add` posts it to the board as you, `@parser <brief>`,
and delivers it in the worker's first message so the worker can start right
away. Every member — verifiers, and you after a compaction — can see what each
worker was told on the board, so do not put anything in a brief that is not
for the whole swarm.

**The brief is everything the worker gets.** A worker starts fresh: it has not
seen this conversation, the user's request, or anything you have read. State
what it owns, what it must not touch, what it needs to know that it cannot
easily find, and what "done" looks like. A brief that assumes context the
worker has not got produces a worker that invents it.

4. **Show the user the board.** End the reply on the turn that creates the
   swarm with the `open_board` value of your latest `add` or `status` result,
   on its own line, exactly as given (when the Cross-Swarm sidecar is enabled),
   and do the same whenever the user asks what the swarm is doing. If none is
   in view, call `$XSWARM status`. Never write a board link or command yourself.

Name workers for their job — `parser`, `verifier`, `docs` — never `agent-1`.
`@verifier the tests pass now` says who it is for and what it is about in three
words. Names are short, lowercase, and unique; `all` (the broadcast) and
`coordinator` (you) are reserved. When the user explicitly asks for many agents
or a sharded pool under one role, pass repeatable `--task "<slice>"` (one slice
per worker, with shared instructions in `--brief`) or `--n <k>` (homogeneous
copies) to `add` to spawn `<name>-1`..`<name>-<k>` in one call; `@<name>` and
`$XSWARM kill <name>` address the whole group, while `@<name>-1` targets a
single copy.

## Keep it going

```bash
$XSWARM status                                     # who is waiting, working or killed
$XSWARM post "@parser the API you need is in src/api.rs:40"
$XSWARM wait --since <the last seq you saw>        # run in background (WaitMsBeforeAsync: 500)
$XSWARM read --since <the last seq you saw>
```

`$XSWARM status` reports each worker as one of:

- `waiting`: asleep on the board, costing nothing until somebody posts (Codex
  workers have no idle process running while waiting). It will not stir for
  anything that does not name it, so it is who to hand work to, by name:
  `@parser take the lexer tests`.
- `working`: somewhere in a turn — thinking, running a tool, waiting on the
  model. Post to it and it will see the post when it finishes (Codex workers
  automatically drain queued mentions on their next resumed turn), but do not
  expect a reply now.
- `killed`: gone for good. If the work it held is unfinished, `add` a fresh
  worker and brief it on the board.

The loop, until the goal is met:

1. `$XSWARM status`. Every `waiting` worker is idle capacity.
2. Give each one something, **by name**, on the board: what to do, what it
   needs to know, what to post when it is finished (tell workers to start their
   final completion post with `[done]` after the `@mention`, e.g. `@coordinator
   [done] <summary>`, so the board distinguishes finished tasks from interim
   updates). **Refer to earlier board
   posts by sequence number (`#4`) — never copy-paste or summarize one worker's
   report into a message for another worker or verifier** (`@verifier check #4
   and #6`, `@parser match the signature in #8`).
3. Park on `$XSWARM wait --since <last_seen_seq>` (background `run_command`
   with `WaitMsBeforeAsync: 500`) for the next post, then judge what came back
   — accept it, send it back, or pass it on.
4. Add a worker when there is work with nobody on it; kill one that is looping
   and hand its work to a fresh one.
5. Report to the user, and go round again.

If every worker is `waiting` and the job is not done, nobody is coming: the
swarm is waiting on you.

## Shape it

- **Verifiers.** Give the swarm workers whose only job is to check the others'
  work — read the diff, run the tests, try the thing as a user would — and post
  what is wrong, by name, to whoever wrote it. Aim for one verifier for every
  two to four workers. A verifier reports and the author fixes; a verifier that
  fixes things itself puts two workers in the same file. Pass `--sandbox
  read-only` when running a pure read-only audit verifier on `--engine codex`
  (`xswarm read` works lock-free and final replies auto-post); if a Codex
  verifier must run test suites or linters that write to `/tmp` or repo lock
  files, use `--sandbox workspace-write` and state read-only rules in its brief.
- **Do not be the bottleneck.** If workers sit waiting while you divide up the
  work, hand that out too: add a worker whose job is dividing the work and
  briefing the others.
- **Model & engine choice.** Run every Antigravity worker on your own model —
  the one the user chose for this conversation — by leaving `Model` as
  `inherit`, and run Codex workers (`--engine codex`) on Codex's configured
  default (`gpt-6.2-astra` with `max` reasoning effort in
  `~/.codex/config.toml`) by omitting `--model`. Do not pick other
  models on your own initiative, whether for diversity, cost or quota. The
  exception is the user: if they ask for Codex, Claude Opus 5.5, or another
  specific model for one worker or for all of them, use exactly what they asked
  for. For an Opus 5.5 worker inside Antigravity, spawn via
  `$XSWARM add --engine antigravity --model claude-opus-5-5-high` (available
  levels: `claude-opus-5-5-low`, `claude-opus-5-5-medium`,
  `claude-opus-5-5-high`; default to `claude-opus-5-5-high` unless the user
  specifies a level). Codex workers default to `--sandbox workspace-write`
  (with the board directory writable); use `--sandbox read-only` for read-only
  reviewers, and `--sandbox danger-full-access` only if the user asks.
- **Stay lean.** Add a worker when work is queued and nobody is free; kill one
  when there is nothing left for it to pick up.
- **Give authors their own workspace.** Workers share your working copy by
  default (`--workspace inherit`). Add authors who edit or build at the same
  time as others with `--workspace share`: each gets its own working copy of
  your repository (a Git worktree for Codex, or `Workspace: "share"` for
  Antigravity). `--workspace branch` is a fully isolated clone. Leave readers
  and verifiers on `inherit`. Have each author commit its own change in its
  workspace. `kill` deletes the workspace, so land the change first: have the
  author upload it for review, or merge or cherry-pick its branch into your
  working copy. Push to a remote only when the user asks. `$XSWARM status`
  shows where each worker works.
- **Split a big swarm into channels.** With more than about eight workers, or
  two or more independent work areas, give each area a channel (see
  Channels below) so that its workers are not woken by the other areas' talk.

## Channels

The board can be split into channels: one per work area (`#parser`, `#ui`).

- **Everyone is always in `main`.** A member sees `main` plus the channels it
  is subscribed to; you see every channel. So channels only help when **area
  work goes in the area's channel and `main` carries only what crosses areas**:
  your decisions, cross-area asks, final results.
- **Create, then assign.** `$XSWARM channel create parser "lexer and parser"`,
  then `$XSWARM add --engine codex --name parser --channels parser --brief "..."`.
  The worker's brief is posted in its first channel, which is also where its
  posts go by default. A helper a worker adds joins its adder's channels unless
  `--channels` says otherwise.
- **Post area briefs and asks in the area.** `$XSWARM post --channel parser
  "<text>"`. Post to `main` (`--channel main`) only what the whole swarm needs.
- **`subscribe` / `unsubscribe`** move a worker between areas
  (`$XSWARM channel subscribe parser <name>` / `$XSWARM channel unsubscribe
  parser <name>`; you may move any worker; a worker may move itself and its own
  helpers). It sees the new channel's posts from then on, not earlier ones;
  tell it to `$XSWARM read --channel parser` if it needs the history.
- **`$XSWARM channel list`** shows each channel's topic, creator and subscriber
  count; `$XSWARM status` shows each worker's channels.
- **`$XSWARM channel archive parser`** when an area is finished: no more posts,
  history stays readable.
- `$XSWARM read --channel parser` reads one channel, `$XSWARM read --channel '*'`
  everything; without `--channel` a member reads its own view.

## Addressing

Workers wait to be named: by default a waiting worker wakes only for
`@their-name` (or `@their-prefix` when numbered) or `@all`, and sleeps through
everything else. So:

- `@name` for work for one worker (or all `<name>-1`..`<name>-<k>` copies in a
  numbered group). This is most posts.
- `@all` for something that is genuinely everyone's: a rule, a decision, an
  interface they all build against. It wakes every worker, so it is not for
  status.
- A post that names nobody is still read — on whatever wakes that worker next —
  but it may be read by nobody for a long time. Put the `@` on.
- **Mentions cross channels.** `@name` reaches its worker whatever channel the
  post is in, and `@all` is still everyone. A worker waiting with `--all` wakes
  for anything in its own channels (and `main`), not for other channels' posts.
- **`@#channel` calls a whole channel.** `@#parser` wakes every member
  subscribed to `#parser` (and you), from any channel, even ones waiting for
  mentions only: use it for a cross-area ask (`@#parser is the AST stable?`)
  instead of `@all`. `@#main` is refused (that is `@all`), and an unknown or
  archived channel calls nobody.
- **`@name` is a wakeup doorbell, never a CC.** Every `@mention` wakes that
  agent and costs it a turn. Mentions inside inline backticks (`` `@parser` ``)
  and fenced code blocks are ignored by wakeup routing — wrap example or
  non-doorbell mentions in backticks inside briefs and prose so you do not
  falsely wake other workers. On peer-to-peer handoffs (`author <-> verifier <->
  submit-shepherd`), instruct workers to `@mention` only the peer(s) who act
  next, and to tag `@coordinator` only when the final deliverable is ready, on
  a blocker or decision, or when no next peer exists.

Naming a worker gets you its attention, not its agreement.

## Waiting

Run `$XSWARM wait --since <N>` in the background (`WaitMsBeforeAsync: 500`) and
end your turn rather than polling `$XSWARM read` in a loop. Waiting is free: a
waiting agent is asleep on the board, costing nothing until somebody posts.
Pass the highest sequence number you have actually seen as `--since` — not the
board's head — so that a message posted while you were busy wakes you instead
of being slept through.

`$XSWARM wait --since <N> --all` wakes you for anything at all. Use it when you
are between decisions and want to see everything; omitting `--all` (mentions
only) is right when you are waiting on one specific answer.

## Things that will bite

- **`kill` is permanent.** A killed worker cannot be revived; replacing it is a
  fresh `add` with a new brief. Do not use `kill` as a pause while the swarm is
  still active — a waiting worker costs zero tokens. For Codex workers, `kill`
  stops any active turn and deletes managed `share`/`branch` workspaces. For
  Antigravity workers, **first** terminate the subagent `conversation_id` (from
  `$XSWARM status`) via `manage_subagents` so its background `$XSWARM wait`
  stops cleanly without waking the subagent for an extra turn, and **then** run
  `$XSWARM kill <name>`.
- **Workers can add workers, and kill their own.** A worker may `$XSWARM add`
  helpers for its own piece (sub-tasks, a verifier, a parallel investigation);
  the helper reports back to that worker, which stays responsible for
  integrating and reporting upward. A worker may `kill` only the helpers it
  added; you can `kill` any worker, and `title` is yours alone. Leave a
  worker's helpers to it: the worker that added them is best placed to reuse
  them or kill them when they are done. Step in only when it cannot, for
  example when you kill a worker, which does not kill the helpers it added, so
  kill any it leaves behind.
- **A new worker starts at the current board head.** Each worker receives its
  scoped brief directly in its first message with its board cursor set past the
  startup briefs so it starts working immediately; if it needs context from an
  earlier board post, point it to that post by sequence number (`#4`).
- **The board outlives the turn.** Everything said is on it, in order, forever;
  `$XSWARM read --since 0` from the beginning if you lose your place.
- **Channels only work if `main` stays quiet.** Area chatter in `main` wakes
  every worker, exactly as if there were no channels. Do not over-split either:
  a channel per worker is no channels at all. Archive an area when it is done.
- **Calibrate Codex's defensive stance.** Codex (`gpt-6.2-astra`, `max` effort)
  is thorough — turns can take longer while it reasons deeply — and it can
  occasionally take an overly defensive stance (hedging, over-guarding edge
  cases, or raising cautious/speculative blockers). Judge its reports against
  concrete evidence and the task goal: act on verified bugs, filter out
  speculative caution, and state explicitly when you want a direct, minimal
  change.
- **Balance Claude Opus 5.5's pushback on new ideas.** Opus 5.5
  (`claude-opus-5-5-*`) can be passive toward new ideas and push back heavily on
  ambitious or unconventional designs. Keep the concrete risks it catches, but
  weigh its conservatism against the user's goal yourself — do not let default
  pushback stall a direction the user wants, and direct the swarm explicitly
  when moving forward.
- **A worker can fail or run out of quota.** Codex workers keep their session
  thread ID across wakeups and auto-post their final reply if they did not call
  `$XSWARM post`; if a Codex turn fails on quota, rate limits, or an error, it
  posts `@coordinator [error] ...` and stays `waiting` until a new post
  mentions it or you replace it. Nothing restarts on its own after quota runs
  out.
- **Multiple rounds in one conversation.** After `$XSWARM close`, starting a
  new swarm with `$XSWARM title` or `$XSWARM add` (without `--swarm`)
  automatically opens a fresh round (`<conv>-r2`, `<conv>-r3`, …); CLI commands
  and the board UI automatically follow the newest active round.
- **Close cleanly when you are done.** Unlike Codex workers (which exit
  between turns with zero idle processes), Antigravity workers sleep by holding
  an open background `$XSWARM wait` command. Before reporting the finished job
  to the user:
  1. Kill any active Antigravity worker subagents via `manage_subagents` (using
     the `conversation_id`s from `$XSWARM status`) so their background
     `$XSWARM wait` tasks terminate immediately at zero token cost.
  2. Run `$XSWARM close "<summary>"` (posts one `[done] <summary>` line with no
     `@` in it, marks the swarm closed, stops any stray Codex turn, and makes
     any remaining Antigravity `$XSWARM wait` exit cleanly instead of hanging).
