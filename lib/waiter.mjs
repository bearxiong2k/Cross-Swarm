import { existsSync, watch } from 'node:fs';
import {
  boardHead,
  findWakeMessages,
  isCoordinatorDoneMessage,
  readMessages,
  readRoster,
  updateMemberFields,
} from './board.mjs';
import { isProcessAlive } from './paths.mjs';

/**
 * Blocks with zero CPU/token overhead until a board message matching `agent`'s
 * wake filter arrives after `since`, the member is killed, the swarm closes, or
 * `timeoutMs` elapses.
 */
export function waitForBoard(
  swarmDir,
  { agent = 'coordinator', since = 0, mentionsOnly = true, timeoutMs = 0 } = {}
) {
  return new Promise((resolve, reject) => {
    const roster0 = readRoster(swarmDir);
    if (!roster0 || !roster0.members[agent]) {
      return reject(new Error(`Member "${agent}" is not on the swarm roster.`));
    }
    if (roster0.members[agent].killed) {
      return resolve({ reason: 'killed', head: boardHead(readMessages(swarmDir)), messages: [] });
    }
    if (roster0.closed) {
      const msgs0 = readMessages(swarmDir);
      const head0 = boardHead(msgs0);
      if (agent === 'coordinator') {
        const unread0 = findWakeMessages(agent, roster0.members[agent], msgs0, since, { mentionsOnly });
        if (unread0.length > 0) {
          return resolve({ reason: 'message', head: head0, messages: unread0 });
        }
        return resolve({ reason: 'closed', head: head0, messages: [] });
      }
      const doneMsg0 = msgs0.find((m) => (Number(m.seq) || 0) > since && isCoordinatorDoneMessage(m));
      return resolve({ reason: 'closed', head: head0, messages: doneMsg0 ? [doneMsg0] : [] });
    }

    const wakeMode = mentionsOnly ? 'mentions' : 'anything';
    updateMemberFields(swarmDir, agent, (m) => {
      if (!m.killed) {
        m.wake_mode = wakeMode;
        m.wait_since = since;
        m.wait_pid = process.pid;
      }
    });

    let settled = false;
    let watcher = null;
    let pollTimer = null;
    let timeoutTimer = null;

    const cleanup = () => {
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
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        updateMemberFields(swarmDir, agent, (m) => {
          if (m.wait_pid === process.pid) m.wait_pid = 0;
          if (!m.killed) {
            if (result.reason === 'closed' || result.reason === 'signal') {
              m.wake_mode = 'mentions';
            } else if (result.reason !== 'killed') {
              m.wake_mode = 'working';
            }
            if (result.reason !== 'killed' && result.head > (Number(m.last_read_seq) || 0)) {
              m.last_read_seq = result.head;
            }
          }
        });
      } catch {}
      resolve(result);
    };

    const onSignal = () => {
      const head = boardHead(readMessages(swarmDir));
      finish({ reason: 'signal', head, messages: [] });
    };

    const check = () => {
      if (settled) return;
      const roster = readRoster(swarmDir);
      const member = roster?.members?.[agent];
      const msgs = readMessages(swarmDir);
      const head = boardHead(msgs);

      if (!member || member.killed) {
        return finish({ reason: 'killed', head, messages: [] });
      }

      const matching = findWakeMessages(agent, member, msgs, since, { mentionsOnly });
      if (matching.length > 0) {
        return finish({ reason: 'message', head, messages: matching });
      }

      if (agent !== 'coordinator') {
        const doneMsg = msgs.find((m) => (Number(m.seq) || 0) > since && isCoordinatorDoneMessage(m));
        if (roster.closed || doneMsg) {
          return finish({ reason: 'closed', head, messages: doneMsg ? [doneMsg] : [] });
        }
      } else {
        if (roster.closed) {
          return finish({ reason: 'closed', head, messages: [] });
        }
        // Detect Codex runners that died abruptly (e.g., SIGKILL / OOM) without
        // clearing codex_pid or posting to the board so the coordinator wakes
        // instead of stalling indefinitely.
        const deadWorkers = [];
        for (const [mName, m] of Object.entries(roster.members || {})) {
          if (!m || m.killed || m.engine !== 'codex') continue;
          const pid = Number(m.codex_pid) || 0;
          if (pid > 0 && !isProcessAlive(pid)) {
            deadWorkers.push(mName);
          }
        }
        if (deadWorkers.length > 0) {
          for (const dName of deadWorkers) {
            try {
              updateMemberFields(swarmDir, dName, (dm) => {
                if (Number(dm.codex_pid) > 0 && !isProcessAlive(Number(dm.codex_pid))) {
                  dm.codex_pid = 0;
                  if (!dm.killed) dm.wake_mode = 'mentions';
                }
              });
            } catch {}
          }
          return finish({ reason: 'worker_died', head, messages: [], dead_workers: deadWorkers });
        }
      }
    };

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    // Check immediately before setting up watchers so we never miss posts
    // that arrived while the agent was busy.
    check();
    if (settled) return;

    if (existsSync(swarmDir)) {
      try {
        watcher = watch(swarmDir, (_ev, filename) => {
          if (!filename || filename === 'board.jsonl' || filename === 'members.json') {
            check();
          }
        });
        watcher.on('error', () => {
          // Fallback interval keeps running cleanly.
        });
      } catch {
        // Rely on fallback poll interval.
      }
    }

    pollTimer = setInterval(check, 500);
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        const head = boardHead(readMessages(swarmDir));
        finish({ reason: 'timeout', head, messages: [] });
      }, timeoutMs);
    }
  });
}

export function formatMessagesForAgent(messages) {
  if (!messages.length) return '(no new messages)';
  return messages
    .map((m) => {
      const ch = m.channel && m.channel !== 'main' ? ` [#${m.channel}]` : '';
      return `#${m.seq} ${m.agent}${ch} (${m.time}):\n${m.text}`;
    })
    .join('\n\n');
}
