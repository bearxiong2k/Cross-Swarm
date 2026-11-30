import { existsSync, watch } from 'node:fs';
import { join } from 'node:path';
import {
  boardHead,
  findWakeMessages,
  readMessages,
  readRoster,
  updateMemberFields,
} from './board.mjs';

/**
 * Blocks with zero CPU/token overhead until a board message matching `agent`'s
 * wake filter arrives after `since`, the member is killed, or `timeoutMs` elapses.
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

    const wakeMode = mentionsOnly ? 'mentions' : 'anything';
    updateMemberFields(swarmDir, agent, (m) => {
      if (!m.killed) {
        m.wake_mode = wakeMode;
        m.wait_since = since;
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
      if (result.reason !== 'killed') {
        try {
          updateMemberFields(swarmDir, agent, (m) => {
            if (!m.killed) {
              m.wake_mode = 'working';
              if (result.head > (Number(m.last_read_seq) || 0)) {
                m.last_read_seq = result.head;
              }
            }
          });
        } catch {}
      }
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
