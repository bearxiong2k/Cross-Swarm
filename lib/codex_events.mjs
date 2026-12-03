import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';
import { NO_TRANSCRIPT, statOf } from '../sidecars/cross_swarm_board/board_cache.mjs';

const ANCHOR_CHECK_BYTES = 64;
const CODEX_CACHE_LIMIT = 256;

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
  if (type === 'agent_message') {
    return { activity: oneLine(item.text || 'Drafting response'), activityKind: 'thinking' };
  }
  return null;
}

function createCodexState() {
  return {
    steps: 0,
    activity: '',
    activityKind: '',
    last: null,
    idle: true,
    inTurn: false,
    lastAgentMessage: '',
    threadId: '',
    fatalError: '',
  };
}

function cloneCodexState(st) {
  return {
    ...st,
    last: st.last ? { ...st.last } : null,
  };
}

function foldCodexLine(st, line) {
  if (!line || !line.trim()) return;
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return;
  }
  if (!ev || typeof ev !== 'object') return;
  const type = String(ev.type || '');

  if (type === 'thread.started') {
    if (typeof ev.thread_id === 'string' && ev.thread_id) st.threadId = ev.thread_id;
    else if (typeof ev.session_id === 'string' && ev.session_id) st.threadId = ev.session_id;
    return;
  }

  if (type === 'turn.started') {
    st.inTurn = true;
    st.idle = false;
    st.activity = '';
    st.activityKind = '';
    st.fatalError = '';
    st.last = { type: 'TURN_STARTED', status: 'RUNNING', error: '' };
    return;
  }

  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = ev.item;
    if (!item || typeof item !== 'object') return;
    // Pre-turn config deprecation notices arrive as item.completed{type:"error"}.
    // Ignore them so they do not falsely trigger failure alerts.
    if (item.type === 'error' && !st.inTurn) return;

    if (type === 'item.completed') {
      st.steps++;
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        st.lastAgentMessage = item.text;
        st.last = { type: 'PLANNER_RESPONSE', status: 'DONE', error: '' };
      } else if (item.type === 'command_execution' && Number.isInteger(item.exit_code) && item.exit_code !== 0) {
        st.last = {
          type: 'GENERIC',
          status: 'ERROR',
          error: oneLine(item.aggregated_output || `command exited ${item.exit_code}`, 240),
        };
      } else {
        st.last = { type: 'GENERIC', status: 'DONE', error: '' };
      }
    }

    const desc = describeCodexItem(item);
    if (desc && st.inTurn) {
      st.activity = desc.activity;
      st.activityKind = desc.activityKind;
    }
    return;
  }

  if (type === 'turn.completed') {
    st.inTurn = false;
    st.idle = true;
    if (!st.last || st.last.type !== 'ERROR_MESSAGE') {
      st.last = { type: 'PLANNER_RESPONSE', status: 'DONE', error: '' };
    }
    return;
  }

  if (type === 'turn.failed' || type === 'error') {
    st.inTurn = false;
    st.idle = true;
    const msg = oneLine(
      ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : '') || 'codex turn failed',
      240
    );
    st.fatalError = msg;
    st.last = { type: 'ERROR_MESSAGE', status: 'ERROR', error: msg };
  }
}

function foldCompleteBuffer(st, buf) {
  if (!buf || !buf.length) return;
  for (let pos = 0; pos < buf.length;) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl < 0 ? buf.length : nl;
    if (end > pos) {
      foldCodexLine(st, buf.toString('utf-8', pos, end));
    }
    pos = end + 1;
  }
}

function buildSummary(st, remBuf, mtime) {
  let effective = st;
  if (remBuf && remBuf.length) {
    const remText = remBuf.toString('utf-8');
    if (remText.trim()) {
      effective = cloneCodexState(st);
      foldCodexLine(effective, remText);
    }
  }
  return {
    steps: effective.steps,
    activity: effective.idle ? '' : effective.activity,
    activityKind: effective.idle ? '' : effective.activityKind,
    last: effective.last ? { ...effective.last } : null,
    idle: effective.idle,
    replied: effective.idle && Boolean(effective.lastAgentMessage),
    replyAsk: '',
    mtime,
    threadId: effective.threadId,
    lastAgentMessage: effective.lastAgentMessage,
    fatalError: effective.fatalError,
  };
}

/**
 * Summarizes a Codex `--json` JSONL log into the exact shape upstream
 * `swarm_board` expects from `summarizeLines(...)`:
 *   { steps, activity, activityKind, last, idle, replied, replyAsk, mtime }
 */
export function summarizeCodexLines(lines, _totalLines, mtime) {
  const st = createCodexState();
  for (let i = 0; i < lines.length; i++) {
    foldCodexLine(st, lines[i]);
  }
  return buildSummary(st, null, mtime);
}

function readExact(fd, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return null;
    total += n;
  }
  return buf;
}

function nextTailAnchor(prevAnchor, slice, completeLen) {
  if (completeLen >= ANCHOR_CHECK_BYTES) {
    return Buffer.from(slice.subarray(completeLen - ANCHOR_CHECK_BYTES, completeLen));
  }
  const keep = Buffer.concat([prevAnchor, slice.subarray(0, completeLen)]);
  return Buffer.from(keep.subarray(Math.max(0, keep.length - ANCHOR_CHECK_BYTES)));
}

function nextHeadAnchor(prevHead, slice, completeLen) {
  if (prevHead.length >= ANCHOR_CHECK_BYTES || completeLen <= 0) return prevHead;
  const keep = Buffer.concat([prevHead, slice.subarray(0, completeLen)]);
  return Buffer.from(keep.subarray(0, Math.min(ANCHOR_CHECK_BYTES, keep.length)));
}

function readAppendedChunk(path, hit) {
  let fd = -1;
  try {
    fd = openSync(path, 'r');
    const fs = fstatSync(fd);
    if (fs.ino !== hit.ino || fs.size < hit.size || hit.readOffset > fs.size) return null;
    if (hit.headAnchor.length > 0) {
      const head = readExact(fd, hit.headAnchor.length, 0);
      if (!head || !head.equals(hit.headAnchor)) return null;
    }
    if (hit.anchor.length > 0) {
      const tail = readExact(fd, hit.anchor.length, hit.readOffset - hit.anchor.length);
      if (!tail || !tail.equals(hit.anchor)) return null;
    }
    const slice = readExact(fd, fs.size - hit.readOffset, hit.readOffset);
    if (!slice) return null;
    if (hit.rem.length > 0 && (slice.length < hit.rem.length || !slice.subarray(0, hit.rem.length).equals(hit.rem))) {
      return null;
    }
    const lastNl = slice.lastIndexOf(0x0a);
    let readOffset = hit.readOffset;
    let anchor = hit.anchor;
    let headAnchor = hit.headAnchor;
    let completeBuf = null;
    if (lastNl >= 0) {
      const completeLen = lastNl + 1;
      completeBuf = slice.subarray(0, completeLen);
      readOffset = hit.readOffset + completeLen;
      anchor = nextTailAnchor(hit.anchor, slice, completeLen);
      headAnchor = nextHeadAnchor(hit.headAnchor, slice, completeLen);
    }
    const remBuf = Buffer.from(slice.subarray(lastNl + 1));
    return { size: fs.size, mtime: fs.mtimeMs, ino: fs.ino, readOffset, anchor, headAnchor, completeBuf, remBuf };
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
  }
}

function readFullChunk(path) {
  let fd = -1;
  try {
    fd = openSync(path, 'r');
    const fs = fstatSync(fd);
    const buf = readExact(fd, fs.size, 0);
    if (!buf) return null;
    const lastNl = buf.lastIndexOf(0x0a);
    const readOffset = lastNl >= 0 ? lastNl + 1 : 0;
    return {
      size: fs.size,
      mtime: fs.mtimeMs,
      ino: fs.ino,
      readOffset,
      anchor: Buffer.from(buf.subarray(Math.max(0, readOffset - ANCHOR_CHECK_BYTES), readOffset)),
      headAnchor: Buffer.from(buf.subarray(0, Math.min(ANCHOR_CHECK_BYTES, readOffset))),
      completeBuf: lastNl >= 0 ? buf.subarray(0, lastNl + 1) : null,
      remBuf: Buffer.from(buf.subarray(lastNl + 1)),
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
  }
}

const codexTranscriptCache = new Map(); // path -> incremental folded state

function putCodexCache(path, entry) {
  codexTranscriptCache.delete(path);
  codexTranscriptCache.set(path, entry);
  if (codexTranscriptCache.size > CODEX_CACHE_LIMIT) {
    codexTranscriptCache.delete(codexTranscriptCache.keys().next().value);
  }
  return entry;
}

/**
 * Incrementally reads and folds a Codex JSONL transcript in O(delta) bytes
 * regardless of file size or total line count, avoiding O(N) full-file
 * re-parses when long Codex sessions grow past 256 KB / 1,024 lines.
 */
export function summarizeCodexTranscript(logPath) {
  if (!logPath) return NO_TRANSCRIPT;
  const s = statOf(logPath);
  if (s.size < 0) {
    codexTranscriptCache.delete(logPath);
    return NO_TRANSCRIPT;
  }

  const hit = codexTranscriptCache.get(logPath);
  if (hit && hit.size === s.size && hit.mtime === s.mtime && hit.ino === s.ino) {
    return putCodexCache(logPath, hit);
  }

  if (hit && hit.readOffset > 0 && s.size >= hit.size && s.ino === hit.ino) {
    const delta = readAppendedChunk(logPath, hit);
    if (delta) {
      foldCompleteBuffer(hit.state, delta.completeBuf);
      const summary = buildSummary(hit.state, delta.remBuf, delta.mtime);
      return putCodexCache(logPath, {
        key: `${delta.mtime}:${delta.size}:${delta.ino}`,
        size: delta.size,
        mtime: delta.mtime,
        ino: delta.ino,
        readOffset: delta.readOffset,
        anchor: delta.anchor,
        headAnchor: delta.headAnchor,
        rem: delta.remBuf,
        state: hit.state,
        summary,
      });
    }
  }

  const full = readFullChunk(logPath);
  if (!full) {
    codexTranscriptCache.delete(logPath);
    return NO_TRANSCRIPT;
  }
  const state = createCodexState();
  foldCompleteBuffer(state, full.completeBuf);
  const summary = buildSummary(state, full.remBuf, full.mtime);
  return putCodexCache(logPath, {
    key: `${full.mtime}:${full.size}:${full.ino}`,
    size: full.size,
    mtime: full.mtime,
    ino: full.ino,
    readOffset: full.readOffset,
    anchor: full.anchor,
    headAnchor: full.headAnchor,
    rem: full.remBuf,
    state,
    summary,
  });
}
