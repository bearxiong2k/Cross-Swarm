import { basename } from 'node:path';
import { NO_TRANSCRIPT, readTranscriptCached } from '../sidecars/cross_swarm_board/board_cache.mjs';

function oneLine(s, maxLen = 96) {
  const out = String(s || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function describeCodexItem(item) {
  if (!item || typeof item !== 'object') return null;
  const type = String(item.type || '');
  if (type === 'command_execution') {
    const cmd = typeof item.command === 'string' ? item.command : '';
    return { activity: oneLine(cmd ? `Run ${cmd}` : 'Run command'), activityKind: 'tool' };
  }
  if (type === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const firstPath = changes[0]?.path || item.path || '';
    const label = firstPath
      ? `Edit ${basename(firstPath)}${changes.length > 1 ? ` (+${changes.length - 1})` : ''}`
      : 'Edit files';
    return { activity: oneLine(label), activityKind: 'tool' };
  }
  if (type === 'mcp_tool_call') {
    const server = item.server ? `${item.server}/` : '';
    const tool = item.tool || item.name || 'mcp tool';
    return { activity: oneLine(`${server}${tool}`), activityKind: 'tool' };
  }
  if (type === 'web_search') {
    const q = item.query ? `Search ${item.query}` : 'Web search';
    return { activity: oneLine(q), activityKind: 'tool' };
  }
  if (type === 'reasoning') {
    const text = item.text || (Array.isArray(item.summary) ? item.summary.join(' ') : '');
    if (!text) return null;
    return { activity: oneLine(text), activityKind: 'thinking' };
  }
  if (type === 'todo_list') {
    return { activity: 'Updating plan', activityKind: 'thinking' };
  }
  return null;
}

/**
 * Summarizes a Codex `--json` JSONL log into the exact shape upstream
 * `swarm_board` expects from `summarizeLines(...)`:
 *   { steps, activity, activityKind, last, idle, replied, replyAsk, mtime }
 */
export function summarizeCodexLines(lines, _totalLines, mtime) {
  let steps = 0;
  let activity = '';
  let activityKind = '';
  let last = null;
  let idle = true;
  let inTurn = false;
  let lastAgentMessage = '';
  let threadId = '';
  let fatalError = '';

  for (let i = 0; i < lines.length; i++) {
    let ev;
    try {
      ev = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    const type = String(ev.type || '');

    if (type === 'thread.started') {
      if (typeof ev.thread_id === 'string' && ev.thread_id) threadId = ev.thread_id;
      else if (typeof ev.session_id === 'string' && ev.session_id) threadId = ev.session_id;
      continue;
    }

    if (type === 'turn.started') {
      inTurn = true;
      idle = false;
      activity = '';
      activityKind = '';
      fatalError = '';
      last = { type: 'TURN_STARTED', status: 'RUNNING', error: '' };
      continue;
    }

    if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
      const item = ev.item;
      if (!item || typeof item !== 'object') continue;
      // Pre-turn config deprecation notices arrive as item.completed{type:"error"}.
      // Ignore them so they do not falsely trigger failure alerts.
      if (item.type === 'error' && !inTurn) continue;

      if (type === 'item.completed') {
        steps++;
        if (item.type === 'agent_message' && typeof item.text === 'string') {
          lastAgentMessage = item.text;
          last = { type: 'PLANNER_RESPONSE', status: 'DONE', error: '' };
        } else if (item.type === 'command_execution' && Number.isInteger(item.exit_code) && item.exit_code !== 0) {
          last = {
            type: 'GENERIC',
            status: 'ERROR',
            error: oneLine(item.aggregated_output || `command exited ${item.exit_code}`, 240),
          };
        } else {
          last = { type: 'GENERIC', status: 'DONE', error: '' };
        }
      }

      const desc = describeCodexItem(item);
      if (desc && inTurn) {
        activity = desc.activity;
        activityKind = desc.activityKind;
      }
      continue;
    }

    if (type === 'turn.completed') {
      inTurn = false;
      idle = true;
      if (!last || last.type !== 'ERROR_MESSAGE') {
        last = { type: 'PLANNER_RESPONSE', status: 'DONE', error: '' };
      }
      continue;
    }

    if (type === 'turn.failed' || type === 'error') {
      inTurn = false;
      idle = true;
      const msg = oneLine(
        ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : '') || 'codex turn failed',
        240
      );
      fatalError = msg;
      last = { type: 'ERROR_MESSAGE', status: 'ERROR', error: msg };
    }
  }

  return {
    steps,
    activity: idle ? '' : activity,
    activityKind: idle ? '' : activityKind,
    last,
    idle,
    replied: idle && Boolean(lastAgentMessage),
    replyAsk: '',
    mtime,
    threadId,
    lastAgentMessage,
    fatalError,
  };
}

export function summarizeCodexTranscript(logPath) {
  if (!logPath) return NO_TRANSCRIPT;
  // Pass partial=false handler: Codex per-worker JSONL logs are compact and
  // readTranscriptCached handles incremental byte-offset tailing automatically.
  return readTranscriptCached(logPath, (lines, totalLines, mtime, isPartial) => {
    if (isPartial) return null;
    return summarizeCodexLines(lines, totalLines, mtime);
  });
}
