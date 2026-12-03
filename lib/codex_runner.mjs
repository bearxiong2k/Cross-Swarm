#!/usr/bin/env node
/**
 * Detached Codex worker runner for Cross-Swarm.
 *
 * Lifecycle (zero idle processes / zero tokens when waiting):
 *   1. Spawned detached by `xswarm add --engine codex` or `xswarm post` when a
 *      Codex worker is mentioned on the board.
 *   2. Acquires a per-worker lock under `<swarmDir>/codex/<name>.lock` so only
 *      one turn runs at a time; concurrent wakeups touch `<name>.wakeup` and exit.
 *   3. Runs `codex exec --json` (turn 1) or `codex exec resume <thread_id> --json`
 *      (turn 2+), streaming JSONL events to `<swarmDir>/codex/<name>.jsonl` for
 *      the Swarm side-pane UI.
 *   4. If Codex did not call `xswarm post` itself during the turn, posts its
 *      final reply to the board automatically (and wakes any mentioned Codex peers).
 *   5. Loops to drain any unread mentions that arrived mid-turn, then sets
 *      `wake_mode: "mentions"` and exits cleanly.
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  boardHead,
  findCodexToWakeForMessage,
  findWakeMessages,
  postMessage,
  readMessages,
  readRoster,
  updateMemberFields,
} from './board.mjs';
import { channelRegistry } from '../sidecars/cross_swarm_board/channels.mjs';
import {
  PLUGIN_ROOT,
  getAppDataDir,
  getSwarmDir,
  isProcessAlive,
} from './paths.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const BIN_DIR = join(PLUGIN_ROOT, 'bin');
const MENTION_TOKEN_RE = /(?:^|[^\p{L}\p{Nd}_-])@[\p{L}\p{Nd}_#-]/u;
const DONE_TAG_RE = /\[done\]/i;

function codexDir(swarmDir) {
  return join(swarmDir, 'codex');
}

function workerLockDir(swarmDir, name) {
  return join(codexDir(swarmDir), `${name}.lock`);
}

function workerWakeFile(swarmDir, name) {
  return join(codexDir(swarmDir), `${name}.wakeup`);
}

export function codexLogPath(swarmDir, name) {
  return join(codexDir(swarmDir), `${name}.jsonl`);
}

/**
 * Spawns detached runner processes for each named Codex worker.
 * Safe to call concurrently — per-worker locking prevents duplicate runs.
 */
export function wakeCodexWorkers(swarmDir, swarmId, names, appData = getAppDataDir()) {
  if (!Array.isArray(names) || names.length === 0) return [];
  const launched = [];
  for (const name of [...new Set(names)]) {
    const dir = codexDir(swarmDir);
    mkdirSync(dir, { recursive: true });
    // Always touch wakeup marker so an already-running worker drains this post
    // before exiting even if the detached child races with its exit check.
    try {
      writeFileSync(workerWakeFile(swarmDir, name), String(Date.now()) + '\n', 'utf-8');
    } catch {}

    const childEnv = {
      ...process.env,
      XSWARM_APP_DATA_DIR: appData,
      ...(process.env.XSWARM_DATA_DIR ? { XSWARM_DATA_DIR: process.env.XSWARM_DATA_DIR } : {}),
      ...(process.env.XSWARM_CODEX_BIN ? { XSWARM_CODEX_BIN: process.env.XSWARM_CODEX_BIN } : {}),
    };
    delete childEnv.XSWARM_DEFER_WAKE;

    const child = spawn(process.execPath, [THIS_FILE, '--swarm', swarmId, '--agent', name], {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    });
    child.unref();
    launched.push({ name, pid: child.pid });
  }
  return launched;
}

function readLockPid(lockDir) {
  try {
    const txt = readFileSync(join(lockDir, 'pid'), 'utf-8').trim();
    const pid = Number(txt);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

function tryAcquireWorkerLock(swarmDir, name) {
  const dir = codexDir(swarmDir);
  mkdirSync(dir, { recursive: true });
  const lockDir = workerLockDir(swarmDir, name);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, 'pid'), String(process.pid) + '\n', 'utf-8');
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const pid = readLockPid(lockDir);
      if (pid && isProcessAlive(pid)) {
        // Active runner already holds the lock; leave a wakeup marker and exit.
        try {
          writeFileSync(workerWakeFile(swarmDir, name), String(Date.now()) + '\n', 'utf-8');
        } catch {}
        return false;
      }
      // Lock might be mid-creation (pid file not written yet): give it a brief moment.
      try {
        const age = Date.now() - statSync(lockDir).mtimeMs;
        if (!pid && age < 2000) {
          const arr = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(arr, 0, 0, 100);
          continue;
        }
      } catch {
        continue;
      }
      // Stale lock from a dead process — reclaim it.
      rmSync(lockDir, { recursive: true, force: true });
    }
  }
  return false;
}

function releaseWorkerLock(swarmDir, name) {
  try {
    rmSync(workerLockDir(swarmDir, name), { recursive: true, force: true });
  } catch {}
}

function consumeWakeFile(swarmDir, name) {
  const wf = workerWakeFile(swarmDir, name);
  if (!existsSync(wf)) return false;
  try {
    rmSync(wf, { force: true });
  } catch {}
  return true;
}

function buildInitialPrompt(swarmId, name, member, extraMsgs) {
  const channels = Array.isArray(member.channels) && member.channels.length
    ? member.channels.map((c) => `#${c}`).join(', ')
    : '#main';
  const isReadOnly = (member.sandbox || 'workspace-write') === 'read-only';
  const lines = [
    `You are Codex worker "@${name}" in a Cross-Swarm (swarm_id: ${swarmId}).`,
    `Working directory: ${member.workspace || process.cwd()} (${member.workspace_mode || 'inherit'} mode)`,
    ...(member.branch ? [`Git branch: ${member.branch}`] : []),
    `Sandbox: ${member.sandbox || 'workspace-write'}`,
    `Subscribed channels: ${channels}`,
    '',
    'Board protocol:',
    '- `xswarm` is on your PATH (`XSWARM_SWARM_ID` and `XSWARM_AGENT` are already set).',
    '- `@name` is a wakeup doorbell, never a CC: tag only the peer(s) who should act next (`@coordinator`, `@verifier`, etc.). Wrap non-doorbell references in backticks (`` `@name` ``) so they do not wake that worker.',
    '- Refer to earlier posts by `#seq` rather than copy-pasting them. Read earlier context with `xswarm read --since 0` (or `xswarm read --seq 4`).',
    '- Do NOT poll `xswarm read` in a loop while working; finish your turn and end it — future `@mentions` resume this session automatically.',
    ...(isReadOnly
      ? [
          '- Because you are in `read-only` sandbox mode, `xswarm read` works (without cursor persistence) while `xswarm post` is unavailable. Write your board message (starting with `@<recipient>`) as your final response and the runner will post it and wake any mentioned peers automatically.',
        ]
      : [
          '- Avoid posting interim `@mentions` that prematurely wake peers before your work is ready. Either finish and let your final response auto-post to the board, OR call `xswarm post "@peer <message>"` once with your complete result (not both).',
        ]),
    '- Start a completion/approval report after the `@mention` with `[done]` (e.g. `@coordinator [done] <summary + verification>`). Do NOT include `[done]` on blocking audit rejections or requests for fixes.',
    '',
    `--- Brief (#${member.initial_brief_seq || 1}) ---`,
    member.initial_brief || '',
  ];
  if (extraMsgs.length > 0) {
    lines.push('', '--- Additional unread board messages ---');
    for (const m of extraMsgs) {
      const ch = m.channel && m.channel !== 'main' ? ` [#${m.channel}]` : '';
      lines.push(`\n#${m.seq} ${m.agent}${ch} (${m.time}):\n${m.text}`);
    }
  }
  return lines.join('\n');
}

function buildResumePrompt(msgs, member) {
  const isReadOnly = (member?.sandbox || 'workspace-write') === 'read-only';
  const lines = ['New board messages since your last turn:'];
  for (const m of msgs) {
    const ch = m.channel && m.channel !== 'main' ? ` [#${m.channel}]` : '';
    lines.push(`\n#${m.seq} ${m.agent}${ch} (${m.time}):\n${m.text}`);
  }
  lines.push(
    '',
    isReadOnly
      ? 'Act on these messages and write your board reply as your final response (it will be posted automatically). Address the next actor with `@name`, and use `[done]` only when approved/complete (omit `[done]` on blocking rejections).'
      : 'Act on these messages and reply on the board once ready (via `xswarm post` or your final response — avoid interim wakeups and do not poll `xswarm read` in a loop). Address the next actor with `@name`, and use `[done]` only when complete/approved (omit `[done]` on blocking rejections).'
  );
  return lines.join('\n');
}

function buildCodexArgs({ isResume, sessionId, workspace, swarmDir, sandbox, model, codexConfig, lastMsgFile }) {
  const mode = sandbox || 'workspace-write';
  const extraConfig = Array.isArray(codexConfig) ? codexConfig : [];
  const configArgs = [];
  for (const kv of extraConfig) {
    configArgs.push('-c', String(kv));
  }

  if (!isResume) {
    const args = [
      'exec',
      '--json',
      '-C',
      workspace,
      '-s',
      mode,
      '--add-dir',
      swarmDir,
      '--skip-git-repo-check',
      '-c',
      'approval_policy="never"',
      '-o',
      lastMsgFile,
    ];
    if (model) args.push('-m', model);
    args.push(...configArgs, '-');
    return args;
  }

  // `codex exec resume` does not accept -C / -s / --add-dir; pass cwd to spawn
  // and configure sandbox + writable_roots via -c overrides.
  const args = [
    'exec',
    'resume',
    '--json',
    '--skip-git-repo-check',
    '-o',
    lastMsgFile,
    '-c',
    `sandbox_mode=${JSON.stringify(mode)}`,
    '-c',
    'approval_policy="never"',
  ];
  if (mode === 'workspace-write') {
    args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([swarmDir])}`);
  }
  if (model) args.push('-m', model);
  args.push(...configArgs, sessionId, '-');
  return args;
}

/**
 * Watches `board.jsonl` and `members.json` from the UNSANDBOXED parent runner
 * while a Codex turn executes, waking any Codex peers mentioned in direct
 * `xswarm post` calls (or newly added Codex helpers via `xswarm add`) made from
 * inside Codex's sandbox where spawning detached `codex` children fails.
 */
function startPeerWakeRelay({ swarmDir, swarmId, senderName, seqBeforeTurn, appData }) {
  let lastScannedSeq = seqBeforeTurn;
  const dispatchedAdds = new Set();
  let watcher = null;
  let pollTimer = null;

  const scan = () => {
    try {
      const roster = readRoster(swarmDir);
      if (!roster) return;
      const msgs = readMessages(swarmDir);
      const registry = channelRegistry(msgs);
      const toWake = new Set();

      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i];
        const seq = Number(msg.seq) || 0;
        if (seq <= lastScannedSeq) continue;
        lastScannedSeq = seq;
        if (msg.agent !== senderName) continue;
        for (const target of findCodexToWakeForMessage(roster, msgs, i, registry, senderName)) {
          toWake.add(target);
        }
      }

      for (const [mName, m] of Object.entries(roster.members || {})) {
        if (
          mName !== senderName &&
          m &&
          !m.killed &&
          m.engine === 'codex' &&
          m.added_by === senderName &&
          !m.initial_dispatched &&
          !m.codex_session_id &&
          !dispatchedAdds.has(mName)
        ) {
          dispatchedAdds.add(mName);
          toWake.add(mName);
        }
      }

      if (toWake.size > 0) {
        wakeCodexWorkers(swarmDir, swarmId, [...toWake], appData);
      }
    } catch {
      // Transient read error; next tick/flush retries cleanly.
    }
  };

  if (existsSync(swarmDir)) {
    try {
      watcher = watch(swarmDir, (_ev, filename) => {
        if (!filename || filename === 'board.jsonl' || filename === 'members.json') {
          scan();
        }
      });
      watcher.on('error', () => {});
    } catch {}
  }
  pollTimer = setInterval(scan, 500);

  return {
    stopAndFlush(flush = true) {
      if (watcher) {
        try {
          watcher.close();
        } catch {}
        watcher = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (flush) scan();
    },
  };
}

function runSingleCodexTurn({ swarmDir, swarmId, name, member, prompt, appData, onChild }) {
  return new Promise((resolve) => {
    const dir = codexDir(swarmDir);
    mkdirSync(dir, { recursive: true });
    const logFile = codexLogPath(swarmDir, name);
    const lastMsgFile = join(dir, `${name}.last.txt`);
    try {
      rmSync(lastMsgFile, { force: true });
    } catch {}

    const isResume = Boolean(member.codex_session_id);
    const workspace = member.workspace || process.cwd();
    const codexBin = process.env.XSWARM_CODEX_BIN || 'codex';
    const args = buildCodexArgs({
      isResume,
      sessionId: member.codex_session_id,
      workspace,
      swarmDir,
      sandbox: member.sandbox || 'workspace-write',
      model: member.raw_model || '',
      codexConfig: member.codex_config || [],
      lastMsgFile,
    });

    const nodeBinDir = dirname(process.execPath);
    const pathParts = [BIN_DIR, nodeBinDir, process.env.PATH || ''].filter(Boolean);
    const env = {
      ...process.env,
      PATH: pathParts.join(':'),
      XSWARM_SWARM_ID: swarmId,
      XSWARM_AGENT: name,
      XSWARM_APP_DATA_DIR: appData,
      // Signal `xswarm post`/`xswarm add` inside Codex's sandbox to let this
      // unsandboxed parent runner wake target Codex peers reliably.
      XSWARM_DEFER_WAKE: '1',
      ...(process.env.XSWARM_DATA_DIR ? { XSWARM_DATA_DIR: process.env.XSWARM_DATA_DIR } : {}),
    };

    let child;
    try {
      child = spawn(codexBin, args, {
        cwd: workspace,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = String(err?.message || err);
      appendFileSync(logFile, JSON.stringify({ type: 'turn.failed', error: { message: msg }, _ts: Date.now() }) + '\n');
      return resolve({ code: 1, threadId: member.codex_session_id || '', lastMessage: '', error: msg });
    }
    if (typeof onChild === 'function') onChild(child);

    let threadId = member.codex_session_id || '';
    let lastAgentMessage = '';
    let fatalError = '';
    let stderrTail = '';
    let buf = '';

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        appendFileSync(logFile, line + '\n', 'utf-8');
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'thread.started' && (ev.thread_id || ev.session_id)) {
            threadId = ev.thread_id || ev.session_id;
            updateMemberFields(swarmDir, name, { codex_session_id: threadId });
          } else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
            lastAgentMessage = ev.item.text;
          } else if (ev.type === 'turn.failed' || ev.type === 'error') {
            fatalError = ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : 'codex error');
          }
        } catch {
          // Non-JSON line (ignored for parsing, still logged).
        }
      }
    });

    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2048);
    });

    child.on('error', (err) => {
      const msg = String(err?.message || err);
      appendFileSync(logFile, JSON.stringify({ type: 'turn.failed', error: { message: msg }, _ts: Date.now() }) + '\n');
      resolve({ code: 1, threadId, lastMessage: '', error: msg });
    });

    child.on('close', (code) => {
      if (buf.trim()) {
        appendFileSync(logFile, buf.trim() + '\n', 'utf-8');
      }
      let finalText = '';
      try {
        if (existsSync(lastMsgFile)) finalText = readFileSync(lastMsgFile, 'utf-8').trim();
      } catch {}
      if (!finalText && lastAgentMessage) finalText = lastAgentMessage.trim();

      const errMsg = fatalError || (code !== 0 ? stderrTail.trim() || `codex exited with code ${code}` : '');
      if (code !== 0 && !fatalError) {
        appendFileSync(logFile, JSON.stringify({ type: 'turn.failed', error: { message: errMsg }, _ts: Date.now() }) + '\n');
      }
      resolve({ code: code ?? 1, threadId, lastMessage: finalText, error: errMsg });
    });

    try {
      child.stdin.end(prompt, 'utf-8');
    } catch {}
  });
}

async function runWorkerLoop({ swarmId, name, appData }) {
  const swarmDir = getSwarmDir(swarmId, appData);
  if (!tryAcquireWorkerLock(swarmDir, name)) return;

  let activeChild = null;
  let activeRelay = null;
  let shuttingDown = false;
  let cleanedUp = false;

  const cleanupLockAndState = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (activeRelay) {
      activeRelay.stopAndFlush(!shuttingDown);
      activeRelay = null;
    }
    try {
      updateMemberFields(swarmDir, name, (m) => {
        if (m.codex_pid === process.pid) m.codex_pid = 0;
        if (!m.killed) m.wake_mode = 'mentions';
      });
    } catch {}
    releaseWorkerLock(swarmDir, name);
  };

  const onSignal = () => {
    shuttingDown = true;
    if (activeChild && activeChild.exitCode === null && !activeChild.killed) {
      try {
        activeChild.kill('SIGTERM');
      } catch {}
    }
    cleanupLockAndState();
    process.exit(0);
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    updateMemberFields(swarmDir, name, (m) => {
      if (!m.killed) {
        m.codex_pid = process.pid;
        m.wake_mode = 'working';
      }
    });

    while (!shuttingDown) {
      consumeWakeFile(swarmDir, name);

      const roster = readRoster(swarmDir);
      const member = roster?.members?.[name];
      if (!member || member.killed || roster.closed || member.engine !== 'codex') break;

      const msgs = readMessages(swarmDir);
      const head = boardHead(msgs);
      const lastRead = Number(member.last_read_seq) || 0;

      const needsInitial = !member.initial_dispatched && !member.codex_session_id;
      const wakeMsgs = findWakeMessages(name, member, msgs, lastRead, {
        mentionsOnly: member.wake_mode !== 'anything',
      });

      if (!needsInitial && wakeMsgs.length === 0) {
        // Double-check wakeup marker right before exiting to avoid losing a race.
        if (consumeWakeFile(swarmDir, name)) continue;
        break;
      }

      const seqBeforeTurn = head;
      const prompt = needsInitial
        ? buildInitialPrompt(swarmId, name, member, wakeMsgs)
        : buildResumePrompt(wakeMsgs, member);

      updateMemberFields(swarmDir, name, (m) => {
        if (!m.killed) {
          m.initial_dispatched = true;
          m.last_read_seq = Math.max(Number(m.last_read_seq) || 0, head);
          m.wake_mode = 'working';
          m.codex_pid = process.pid;
        }
      });

      activeRelay = startPeerWakeRelay({
        swarmDir,
        swarmId,
        senderName: name,
        seqBeforeTurn,
        appData,
      });

      const result = await runSingleCodexTurn({
        swarmDir,
        swarmId,
        name,
        member,
        prompt,
        appData,
        onChild: (c) => {
          activeChild = c;
        },
      });
      activeChild = null;
      if (activeRelay) {
        activeRelay.stopAndFlush();
        activeRelay = null;
      }

      if (shuttingDown) break;

      // Re-read state after turn: abort posting if member was killed or swarm closed mid-turn.
      const afterRoster = readRoster(swarmDir);
      const afterMember = afterRoster?.members?.[name];
      if (!afterMember || afterMember.killed || afterRoster.closed) break;

      const afterMsgs = readMessages(swarmDir);
      const selfPosts = afterMsgs.filter(
        (m) => m.agent === name && (Number(m.seq) || 0) > seqBeforeTurn
      );
      const postedSelf = selfPosts.length > 0;
      const postedDoneSelf = selfPosts.some((m) => DONE_TAG_RE.test(String(m.text || '')));
      const finalText = String(result.lastMessage || '').trim();
      const finalHasDone = DONE_TAG_RE.test(finalText);
      const finalCitesOwnPost = selfPosts.some((m) =>
        new RegExp(`#${m.seq}\\b`).test(finalText)
      );
      const shouldAutoPostFinal =
        !postedSelf || (!postedDoneSelf && finalHasDone && !finalCitesOwnPost);

      if (result.code === 0 && finalText && shouldAutoPostFinal) {
        const body = MENTION_TOKEN_RE.test(finalText)
          ? finalText
          : `@coordinator ${finalText}`;
        const posted = postMessage(swarmDir, { agent: name, text: body });
        if (posted.codexToWake.length > 0) {
          wakeCodexWorkers(swarmDir, swarmId, posted.codexToWake, appData);
        }
      } else if (!postedSelf && result.error) {
        const shortErr = result.error.replace(/\s+/g, ' ').slice(0, 300);
        const posted = postMessage(swarmDir, {
          agent: name,
          text: `@coordinator [error] Codex worker "${name}" failed: ${shortErr}`,
        });
        if (posted.codexToWake.length > 0) {
          wakeCodexWorkers(swarmDir, swarmId, posted.codexToWake, appData);
        }
      } else if (!postedSelf && result.code === 0 && !finalText) {
        const posted = postMessage(swarmDir, {
          agent: name,
          text: `@coordinator [error] Codex worker "${name}" exited without posting a reply.`,
        });
        if (posted.codexToWake.length > 0) {
          wakeCodexWorkers(swarmDir, swarmId, posted.codexToWake, appData);
        }
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanupLockAndState();
  }
}

function parseRunnerArgs(argv) {
  let swarmId = '';
  let name = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--swarm') swarmId = argv[++i] || '';
    else if (argv[i] === '--agent') name = argv[++i] || '';
  }
  return { swarmId, name };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { swarmId, name } = parseRunnerArgs(process.argv.slice(2));
  if (!swarmId || !name) {
    console.error('Usage: codex_runner.mjs --swarm <id> --agent <name>');
    process.exit(2);
  }
  runWorkerLoop({ swarmId, name, appData: getAppDataDir() }).catch((err) => {
    console.error(`[codex_runner] fatal:`, err);
    process.exit(1);
  });
}
