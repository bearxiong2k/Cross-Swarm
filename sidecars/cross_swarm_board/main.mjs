/**
 * Cross-Swarm Board sidecar backend.
 *
 * Serves the live swarm board, mixed Antigravity and Codex roster, and
 * @mention graph for the current conversation's swarm.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL,
  MAIN,
  activeAt,
  channelMentions,
  channelsAt,
  currentChannels,
  effectiveChannels,
  memberView,
  visibleUnread,
} from './channels.mjs';
import {
  NO_TRANSCRIPT,
  buildPinnedMessages,
  buildTailFields,
  computeDerivedBoard,
  findFirstUnreadSeq,
  narratorRefSeqs,
  parsePositiveInt,
  prefixViewKey,
  readBoardCached,
  readTranscriptCached,
  sliceEarlierMessages,
  statOf,
} from './board_cache.mjs';
import { summarizeCodexTranscript } from '../../lib/codex_events.mjs';
import {
  compareSwarmCandidates,
  getAppDataDir,
  getSwarmsRoot,
  isProcessAlive,
  isSafeId,
  swarmSortTimestamp,
} from '../../lib/paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STATIC = {
  '/styles.css': ['styles.css', 'text/css'],
  '/app.js': ['app.js', 'application/javascript'],
  '/gif.js': ['gif.js', 'application/javascript'],
  '/hive.js': ['hive.js', 'application/javascript'],
  '/hive.css': ['hive.css', 'text/css'],
  '/narrator_bootstrap.js': ['narrator_bootstrap.js', 'text/plain'],
};

const CONV_ID_RE = /^[0-9a-f-]{8,}$/i;
const NARRATOR_RE = /^narrator(?:-(\d+))?$/;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const VIEW_MAX_BYTES = 64 * 1024;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const ROSTER_SCAN_TTL_MS = 3000;

const BUILTIN_OVERVIEW = process.env.SWARM_OVERVIEW === 'true';
const GRAPH_TAB = process.env.SWARM_GRAPH_TAB !== 'false';
const RAW_TAB = process.env.SWARM_RAW_TAB === 'true';

function roleOf(name, m) {
  const r = typeof m?.role === 'string' ? m.role : '';
  if (r && r !== 'worker') return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ''));
  return match ? match[1] : r;
}

function isRoleWorker(name, m) {
  const r = roleOf(name, m);
  return Boolean((r && r !== 'worker' && r !== 'coordinator') || ROLE_WORKER_RE.test(String(name ?? '')));
}

function safeReaddir(path) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

const fileCache = new Map();
function readCached(path, maxBytes = Infinity) {
  const s = statOf(path);
  if (s.size < 0) {
    fileCache.delete(path);
    return { text: null, ...s };
  }
  if (s.size > maxBytes) {
    fileCache.delete(path);
    return { text: null, tooLarge: true, ...s };
  }
  const key = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = fileCache.get(path);
  if (hit && hit.key === key) {
    fileCache.delete(path);
    fileCache.set(path, hit);
    return { text: hit.text, ...s };
  }
  let text = null;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return { text: null, ...s };
  }
  fileCache.delete(path);
  fileCache.set(path, { key, text });
  if (fileCache.size > 512) fileCache.delete(fileCache.keys().next().value);
  return { text, ...s };
}

function parseRoster(text) {
  try {
    const r = JSON.parse(text);
    if (!r || typeof r !== 'object') return null;
    return {
      title: r.title || '',
      closed: Boolean(r.closed),
      created_at: typeof r.created_at === 'string' ? r.created_at : '',
      closed_at: typeof r.closed_at === 'string' ? r.closed_at : '',
      members: r.members && typeof r.members === 'object' ? r.members : {},
    };
  } catch {
    return null;
  }
}

// Conversation titles via agentapi, fetched asynchronously and cached.
const titleCache = new Map();
function fetchTitle(conv) {
  if (!CONV_ID_RE.test(conv)) return Promise.resolve('');
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const args = [...(exe ? ['agentapi'] : []), 'get-conversation-metadata', conv];
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf-8', timeout: 5000 }, (err, stdout) => {
      if (err) return resolve('');
      try {
        const md = JSON.parse(stdout || '{}');
        resolve(md.title || md.summary || md.name || md.metadata?.title || md.conversation?.title || '');
      } catch {
        resolve('');
      }
    });
  });
}
function convTitle(conv) {
  const cached = titleCache.get(conv);
  if (typeof cached === 'string') return cached;
  if (!cached) titleCache.set(conv, fetchTitle(conv).then((t) => titleCache.set(conv, t)));
  return '';
}

// ---------------------------------------------------------------------------
// Swarm discovery under Cross-Swarm's own data root.
// ---------------------------------------------------------------------------

let swarmScan = { builtAt: 0, root: '', rootMtime: -1, list: [] };
function listSwarms(appData) {
  const now = Date.now();
  const root = getSwarmsRoot(appData);
  const rootMtime = statOf(root).mtime;
  if (
    swarmScan.root === root &&
    swarmScan.rootMtime === rootMtime &&
    now - swarmScan.builtAt < ROSTER_SCAN_TTL_MS
  ) {
    return swarmScan.list;
  }
  const list = [];
  for (const id of safeReaddir(root)) {
    if (!isSafeId(id)) continue;
    const dir = join(root, id);
    if (existsSync(join(dir, 'members.json'))) {
      list.push({ id, dir });
    }
  }
  swarmScan = { builtAt: now, root, rootMtime, list };
  return list;
}

function rosterInfoAt(dir) {
  const f = readCached(join(dir, 'members.json'));
  if (f.text == null) return null;
  const roster = parseRoster(f.text);
  return roster ? { roster, mtime: f.mtime } : null;
}

const memberNamed = (roster, conv) =>
  Object.entries(roster?.members || {}).find(([, m]) => m?.conversation_id === conv)?.[0] || null;

function resolveSwarm(conv) {
  const appData = getAppDataDir();
  if (!conv || !isSafeId(conv)) return { appData, swarm: null, dir: null, member: null };
  const candidates = [];
  for (const { id, dir } of listSwarms(appData)) {
    const info = rosterInfoAt(dir);
    if (!info) continue;
    const { roster, mtime } = info;
    let member = memberNamed(roster, conv);
    if (!member && id === conv) member = 'coordinator';
    if (!member) continue;
    const createdMs = roster.created_at && Number.isFinite(Date.parse(roster.created_at))
      ? Date.parse(roster.created_at)
      : mtime;
    candidates.push({
      swarmId: id,
      dir,
      member,
      closed: Boolean(roster.closed),
      createdMs,
      activityMs: swarmSortTimestamp(roster, mtime),
    });
  }
  if (!candidates.length) return { appData, swarm: null, dir: null, member: null };
  candidates.sort((a, b) => compareSwarmCandidates(a, b, conv));
  const best = candidates[0];
  return { appData, swarm: best.swarmId, dir: best.dir, member: best.member };
}

// ---------------------------------------------------------------------------
// Antigravity transcript summary (matching upstream main.mjs + xswarm CLI hints)
// ---------------------------------------------------------------------------

const transcriptPath = (appData, conv) =>
  join(appData, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');

function unquote(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(s, maxLen = 96) {
  const out = String(s || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function describeToolCall(tc) {
  const name = tc?.name || '';
  if (!name) return '';
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  if (name === 'run_command') {
    const cmd = unquote(args.CommandLine);
    if (/\bxswarm\s+wait\b/.test(cmd)) return 'Waiting for posts';
    if (/\bxswarm\s+post\b/.test(cmd)) return 'Posting to the board';
    if (/\bxswarm\s+read\b/.test(cmd)) return 'Reading the board';
  }
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const path = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (path) {
    const verb = { read_file: 'Read', write_file: 'Write', edit_file: 'Edit' }[name];
    if (verb) return `${verb} ${basename(path)}`;
  }
  if (name === 'code_search' && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  return name;
}

function thinkingHeading(thinking) {
  if (typeof thinking !== 'string') return '';
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return hs.length ? oneLine(hs[hs.length - 1][1]) : '';
}

function turnEnded(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return false;
    }
    if (!step || typeof step !== 'object') return false;
    if (step.type === 'GENERIC') continue;
    if (step.type !== 'PLANNER_RESPONSE') return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    return calls.length === 0;
  }
  return false;
}

function summarizeAntigravityLines(lines, totalLines, mtime, isPartial = false) {
  let steps = totalLines;
  let activity = '';
  let activityKind = '';
  let last = null;
  let bounded = !isPartial;
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    if (!last && Number.isFinite(step.step_index) && step.step_index >= 0) {
      steps = Math.max(steps, Math.floor(step.step_index) + 1 + (lines.length - 1 - i));
    }
    if (!last) {
      last = {
        type: String(step.type || ''),
        status: String(step.status || ''),
        error: typeof step.error === 'string' ? oneLine(step.error, 240) : '',
      };
    }
    if (step.type === 'USER_INPUT') {
      bounded = true;
      break;
    }
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const labeled = calls.filter((tc) => describeToolCall(tc)).pop();
    const label = labeled ? describeToolCall(labeled) : '';
    const heading = thinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = 'tool';
    } else if (heading) {
      activity = heading;
      activityKind = 'thinking';
    } else {
      continue;
    }
    bounded = true;
    break;
  }
  if (!bounded) return null;
  const idle = turnEnded(lines);
  return { steps, activity, activityKind, last, idle, replied: idle, replyAsk: '', mtime };
}

function summarizeMemberTranscript(appData, dir, name, m) {
  if (m?.engine === 'codex') {
    return summarizeCodexTranscript(join(dir, 'codex', `${name}.jsonl`));
  }
  const conv = m?.conversation_id;
  if (!appData || !conv || !CONV_ID_RE.test(conv)) return NO_TRANSCRIPT;
  return readTranscriptCached(transcriptPath(appData, conv), summarizeAntigravityLines);
}

function statusOf(m, tr) {
  if (m.killed) return 'killed';
  if (m.engine === 'codex') {
    return isProcessAlive(m.codex_pid) ? 'working' : 'waiting';
  }
  const waitPid = Number(m.wait_pid) || 0;
  if (waitPid > 0) {
    if (isProcessAlive(waitPid)) return 'waiting';
    if (typeof tr?.idle === 'boolean') return tr.idle ? 'waiting' : 'working';
    return 'stopped';
  }
  if (m.wake_mode === 'mentions' || m.wake_mode === 'anything') return 'waiting';
  if (typeof tr?.idle === 'boolean') return tr.idle ? 'waiting' : 'working';
  return 'working';
}

function boardTimeMs(t) {
  const ms = t ? Date.parse(String(t).replace(' ', 'T')) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function stepFailure(tr, now) {
  const last = tr?.last;
  if (!last) return null;
  const modelError = last.type === 'ERROR_MESSAGE';
  const settledToolError = last.status === 'ERROR' && now - (tr.mtime || 0) >= STEP_ERROR_SETTLE_MS;
  if (!modelError && !settledToolError) return null;
  const text = last.error || (modelError ? 'model error' : 'step failed');
  return { kind: QUOTA_RE.test(text) ? 'quota' : 'error', text };
}

function systemAttention(members, now) {
  const out = [];
  for (const m of members) {
    if (m.killed || m.narrator || m.roleWorker) continue;
    if (m.failure) {
      out.push({
        id: `sys-${m.name}-${m.failure.kind}`,
        kind: m.failure.kind,
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: last step failed (${m.failure.kind === 'quota' ? 'quota' : 'error'})`,
        detail: m.failure.text,
      });
    } else if (m.status === 'working' && m.transcriptMtime && now - m.transcriptMtime > STUCK_MS) {
      out.push({
        id: `sys-${m.name}-stuck`,
        kind: 'stuck',
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: no progress, and not waiting on the board`,
        detail: '',
        since: m.transcriptMtime,
      });
    }
  }
  return out;
}

function narratorRank(name, m) {
  if (roleOf(name, m) !== 'narrator') return -1;
  const match = NARRATOR_RE.exec(name) || /-(\d+)$/.exec(name);
  return match?.[1] ? Number(match[1]) : 1;
}

function pickNarrator(roster) {
  let live = null;
  let dead = null;
  for (const [name, m] of Object.entries(roster.members)) {
    if (!m || typeof m !== 'object') continue;
    const rank = narratorRank(name, m);
    if (rank < 0) continue;
    if (m.killed) {
      if (!dead || rank > dead.rank) dead = { name, rank };
    } else if (!live || rank > live.rank) {
      live = { name, rank };
    }
  }
  return (live || dead)?.name || null;
}

function narratorStateOf(m) {
  if (!m) return 'absent';
  if (m.killed) return 'killed';
  if (m.failure) return 'paused';
  return m.status === 'waiting' ? 'waiting' : 'working';
}

function readView(dir) {
  const jf = readCached(join(dir, 'view.json'), VIEW_MAX_BYTES);
  const hf = readCached(join(dir, 'view.html'), VIEW_MAX_BYTES);
  let json = null;
  let jsonError = '';
  if (jf.tooLarge) jsonError = 'too_large';
  else if (jf.size >= 0) {
    try {
      const v = JSON.parse(jf.text ?? '');
      if (v && typeof v === 'object' && !Array.isArray(v)) json = v;
      else jsonError = 'invalid';
    } catch {
      jsonError = 'invalid';
    }
  }
  let htmlError = '';
  if (hf.tooLarge) htmlError = 'too_large';
  else if (hf.size >= 0 && !hf.text?.trim()) htmlError = 'empty';
  return {
    etag: `${jf.mtime}:${jf.size}:${jf.ino}|${hf.mtime}:${hf.size}:${hf.ino}`,
    refs: json ? narratorRefSeqs(json.attention) : [],
    view: {
      exists: jf.size >= 0 || hf.size >= 0,
      dir,
      source: 'swarm',
      json,
      jsonMtime: json ? jf.mtime : 0,
      jsonError,
      html: htmlError ? null : hf.text,
      htmlKey: hf.size < 0 ? '' : `${dir}|${hf.mtime}:${hf.size}`,
      htmlMtime: hf.size < 0 ? 0 : hf.mtime,
      htmlError,
    },
    rawJson: jf.text || '',
  };
}

const rosterNames = (roster) =>
  Object.keys(roster.members).filter((n) => roster.members[n] && typeof roster.members[n] === 'object');

function channelAddressees(roster, names, msgs, channels) {
  if (!channels.length || !msgs.some((m) => String(m.text ?? '').includes('@#'))) return null;
  const active = activeAt(channels, msgs);
  const sets = new Map(
    names.map((n) => {
      const m = roster.members[n];
      const role = typeof m.role === 'string' ? m.role : '';
      const current = currentChannels(n, Array.isArray(m.channels) ? m.channels : null, msgs);
      return [n, channelsAt(n, current, msgs).map((set) => effectiveChannels(role, set, n))];
    })
  );
  return (i, text) => {
    const chans = channelMentions(text).filter((c) => c !== MAIN && active[i]?.(c));
    if (!chans.length) return null;
    const members = names.filter((n) => {
      const set = sets.get(n)[i];
      return set.includes(ALL) || chans.some((c) => set.includes(c));
    });
    return { channels: chans, members };
  };
}

function derivedBoard(appData, id, dir) {
  const membersFile = readCached(join(dir, 'members.json'));
  const board = readBoardCached(join(dir, 'board.jsonl'));
  const roster = parseRoster(membersFile.text || '') || { title: '', members: {} };
  return computeDerivedBoard(
    `xswarm\0${appData}\0${id}`,
    `${board.mtime}:${board.size}:${board.ino}`,
    board.epoch,
    roster,
    rosterNames(roster),
    board.msgs,
    null,
    { roleOf, isRoleWorker, boardTimeMs, channelAddressees }
  );
}

function buildSnapshot(appData, id, dir) {
  const membersFile = readCached(join(dir, 'members.json'));
  const board = readBoardCached(join(dir, 'board.jsonl'));
  const roster = parseRoster(membersFile.text || '') || { title: '', members: {} };
  const msgs = board.msgs;
  const title = roster.title || convTitle(id);
  const head = msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;
  const names = rosterNames(roster);
  const transcripts = new Map(names.map((n) => [n, summarizeMemberTranscript(appData, dir, n, roster.members[n])]));
  const trKeys = names.map((n) => `${n}:${transcripts.get(n).key}`).join(',');
  const vf = readView(dir);
  const derived = computeDerivedBoard(
    `xswarm\0${appData}\0${id}`,
    `${board.mtime}:${board.size}:${board.ino}`,
    board.epoch,
    roster,
    names,
    msgs,
    null,
    { roleOf, isRoleWorker, boardTimeMs, channelAddressees }
  );
  const { messages, posts, edgeList, channels, rosterToken, summary } = derived;
  const now = Date.now();
  const failures = new Map(names.map((n) => [n, stepFailure(transcripts.get(n).summary, now)]));
  const stuckKeys = names
    .map((n) => {
      const f = failures.get(n);
      const mt = transcripts.get(n).summary?.mtime || 0;
      const m = roster.members[n];
      const pidAlive = m?.engine === 'codex'
        ? (isProcessAlive(m.codex_pid) ? '1' : '0')
        : (Number(m?.wait_pid) > 0 ? (isProcessAlive(Number(m.wait_pid)) ? 'w1' : 'w0') : '');
      return `${f ? f.kind : ''}${mt && now - mt > STUCK_MS ? 's' : ''}${pidAlive}`;
    })
    .join(',');
  const sourceKey = `${membersFile.mtime}:${membersFile.size}:${membersFile.ino}|${board.mtime}:${board.size}:${board.ino}:${board.epoch}`;
  const etag = `${sourceKey}|${title}|${trKeys}|${vf.etag}|${stuckKeys}`;

  const members = names.map((name) => {
    const m = roster.members[name];
    const last = Number(m.last_read_seq) || 0;
    const tr = transcripts.get(name).summary;
    const role = roleOf(name, m);
    const isCodex = m.engine === 'codex';
    let unread = Math.max(0, head - last);
    let chanFields = {};
    if (channels.length) {
      const storedRole = typeof m.role === 'string' ? m.role : '';
      const current = currentChannels(name, Array.isArray(m.channels) ? m.channels : null, msgs);
      unread = visibleUnread(name, storedRole, current, msgs, last, channels);
      chanFields = { channels: effectiveChannels(storedRole, current, name).filter((c) => typeof c === 'string') };
    }
    const postInfo = posts.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
    const updTs = typeof m.updated_at === 'string' ? Date.parse(m.updated_at) : NaN;
    const codexSeen = Math.max(
      Number.isFinite(updTs) ? updTs : 0,
      Number(tr?.mtime) || 0,
      Number.isFinite(postInfo.lastPostTs) ? postInfo.lastPostTs : 0
    );

    return {
      name,
      conversation_id: isCodex
        ? `codex:${m.codex_session_id || name}`
        : m.conversation_id || '',
      model: m.model || (isCodex ? 'codex' : ''),
      role,
      wake_mode: m.wake_mode || '',
      status: statusOf(m, tr),
      wait_since: Number(m.wait_since) || 0,
      last_read_seq: last,
      unread,
      last_nudged_seq: 0,
      last_park_blocked_seq: 0,
      killed: !!m.killed,
      steps: tr?.steps || 0,
      activity: tr?.activity || '',
      activityKind: tr?.activityKind || '',
      replied: !!tr?.replied,
      replyAsk: tr?.replyAsk || '',
      narrator: narratorRank(name, m) >= 0,
      roleWorker: isRoleWorker(name, m),
      failure: failures.get(name),
      transcriptMtime: tr?.mtime || 0,
      ...(typeof m.workspace_mode === 'string' && m.workspace_mode ? { workspace_mode: m.workspace_mode } : {}),
      ...(typeof m.workspace === 'string' && m.workspace ? { workspace: m.workspace } : {}),
      ...postInfo,
      ...chanFields,
      ...(isCodex
        ? {
            owner: { label: 'codex-cli', kind: 'AGENT' },
            local: false,
            last_seen: codexSeen || null,
          }
        : {}),
    };
  });

  members.sort(
    (a, b) => (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name)
  );

  const narratorName = pickNarrator(roster);
  const nm = narratorName ? members.find((m) => m.name === narratorName) : null;
  const narratorState = narratorStateOf(nm);

  const out = {
    id,
    title,
    appData,
    dir,
    etag,
    head,
    members,
    messages,
    ...(channels.length ? { channels } : {}),
    edges: edgeList,
    narrator: nm
      ? {
          name: nm.name,
          conversation_id: nm.conversation_id,
          state: narratorState,
          reason: nm.failure?.kind || '',
          detail: nm.failure?.text || '',
          last_read_seq: nm.last_read_seq,
          transcriptMtime: nm.transcriptMtime,
        }
      : null,
    narratorState,
    view: vf.view,
    ...(BUILTIN_OVERVIEW ? { builtinOverview: true } : {}),
    ...(GRAPH_TAB ? { graphTab: true } : {}),
    ...(RAW_TAB ? { rawTab: true } : {}),
    allowedFiles: {},
    urlHosts: ['docs.google.com'],
    systemAttention: systemAttention(members, now),
  };
  Object.defineProperty(out, '_rosterKey', { value: rosterToken });
  Object.defineProperty(out, '_summary', { value: summary });
  Object.defineProperty(out, '_viewRefs', { value: vf.refs });
  return out;
}

function unseenBy(snap, member) {
  const me = member && snap.channels ? snap.members.find((m) => m.name === member) : null;
  if (!me) return {};
  const { visible } = memberView(me.name, me.role, me.channels, snap.messages, snap.channels);
  return { unseen: snap.messages.filter((_, i) => !visible[i]).map((m) => m.seq) };
}

function readRawFiles(dir) {
  const board = (() => {
    try {
      return readFileSync(join(dir, 'board.jsonl'), 'utf-8');
    } catch {
      return '';
    }
  })();
  return {
    members: readCached(join(dir, 'members.json')).text || '',
    board,
    view: readView(dir).rawJson,
  };
}

// ---------------------------------------------------------------------------
// Exported route handlers (also directly unit-testable without starting HTTP).
// ---------------------------------------------------------------------------

export function handleSwarmRequest(data = {}, defaultConv = '') {
  const conv = data.conversationId || defaultConv || '';
  if (!conv || !isSafeId(conv)) return { conversationId: conv || null, swarm: null, member: null };
  const { appData, swarm, dir, member } = resolveSwarm(conv);
  if (!swarm) return { conversationId: conv, swarm: null, member: null };
  const snap = buildSnapshot(appData, swarm, dir);
  const etag = `${swarm}|${member || ''}|${snap.etag}`;
  if (data.etag && data.etag === etag) return { conversationId: conv, swarm, member, unchanged: true, etag };
  const omitRaw = data.omitRaw === '1' || data.omitRaw === 'true';
  const tailCount = parsePositiveInt(data.tail);
  const unseenObj = unseenBy(snap, member);
  const base = {
    conversationId: conv,
    swarm,
    member,
    ...snap,
    ...(omitRaw ? {} : { raw: readRawFiles(dir) }),
    ...unseenObj,
    etag,
  };
  const hasCursor = data.since !== undefined && data.since !== '' && data.known !== undefined && data.known !== '';
  if (!hasCursor && !omitRaw && !tailCount) return base;
  const since = Number(data.since);
  const known = Number(data.known);
  const prefixOk =
    hasCursor &&
    Boolean(data.rosterKey) &&
    data.rosterKey === snap._rosterKey &&
    Number.isInteger(since) &&
    Number.isInteger(known) &&
    since >= 0 &&
    known >= 0 &&
    ((known === 0 && since === 0 && snap.messages.length === 0) ||
      (known > 0 && known <= snap.messages.length && snap.messages[known - 1]?.seq === since));
  const appendTail = prefixOk ? snap.messages.slice(known) : null;
  const canDelta = Boolean(appendTail) && !appendTail.some((m) => m.control);
  const prefixLen = canDelta ? known : snap.messages.length;
  const endOffset = tailCount > 0 && prefixLen > tailCount ? prefixLen - tailCount : 0;
  const isTailed = endOffset > 0;
  const viewKey = isTailed ? prefixViewKey(snap, endOffset) : '';
  const tailFields = !canDelta && isTailed ? buildTailFields(snap, tailCount) : null;
  const deltaPins =
    canDelta && isTailed && (data.viewKey ?? '') !== viewKey
      ? { pinnedMessages: buildPinnedMessages(snap, endOffset) }
      : null;
  const firstUnread = isTailed ? findFirstUnreadSeq(snap, member, unseenObj.unseen, endOffset) : 0;
  return {
    ...base,
    rosterKey: snap._rosterKey,
    ...(viewKey ? { viewKey } : {}),
    ...(firstUnread > 0 ? { firstUnreadSeq: firstUnread } : {}),
    ...(canDelta ? { messages: appendTail, delta: true, since, ...deltaPins } : tailFields || {}),
  };
}

export function handleMessagesRequest(data = {}, defaultConv = '') {
  const conv = data.conversationId || defaultConv || '';
  if (!conv || !isSafeId(conv)) return { conversationId: conv || null, swarm: null, messages: [] };
  const { appData, swarm, dir } = resolveSwarm(conv);
  if (!swarm) return { conversationId: conv, swarm: null, messages: [] };
  return { conversationId: conv, swarm, ...sliceEarlierMessages(derivedBoard(appData, swarm, dir), data) };
}

export function handleRawRequest(data = {}, defaultConv = '') {
  const conv = data.conversationId || defaultConv || '';
  if (!conv || !isSafeId(conv)) return { conversationId: conv || null, swarm: null, raw: null };
  const { swarm, dir } = resolveSwarm(conv);
  if (!swarm) return { conversationId: conv, swarm: null, raw: null };
  return { conversationId: conv, swarm, raw: readRawFiles(dir) };
}

function canonicalBrainFile(target, appData) {
  if (!target || target.length > 4096 || !isAbsolute(target)) return null;
  if (/[%\0\\]/.test(target)) return null;
  if (target.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  try {
    const brainReal = realpathSync(join(appData, 'brain'));
    const root = brainReal.endsWith(sep) ? brainReal : brainReal + sep;
    const real = realpathSync(target);
    return real.startsWith(root) && statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

async function startSidecar() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

  for (const [route, [file, type]] of Object.entries(STATIC)) {
    app.api(
      route,
      () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType: type }),
      'GET'
    );
  }

  app.api('/api/swarm', (data) => handleSwarmRequest(data, app.config.conversationId || ''), 'GET');
  app.api('/api/swarm/messages', (data) => handleMessagesRequest(data, app.config.conversationId || ''), 'GET');
  app.api('/api/swarm/raw', (data) => handleRawRequest(data, app.config.conversationId || ''), 'GET');

  const FRAME_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
  app.api(
    '/api/frame',
    (data) => {
      const notFound = () => new Response('not found', { status: 404 });
      const conv = data.conversationId || app.config.conversationId || '';
      const target = typeof data.path === 'string' ? data.path : '';
      if (!conv || !isSafeId(conv) || !target) return notFound();
      const { appData, swarm } = resolveSwarm(conv);
      if (!swarm) return notFound();
      const type = FRAME_EXT[(target.match(/\.[a-z]+$/i)?.[0] || '').toLowerCase()];
      const real = type && canonicalBrainFile(target, appData);
      if (!real) return notFound();
      try {
        if (statSync(real).size > 8 * 1024 * 1024) return notFound();
        return new Response(readFileSync(real), {
          contentType: type,
          headers: { 'Cache-Control': 'private, max-age=3600' },
        });
      } catch {
        return notFound();
      }
    },
    'GET'
  );

  app.run();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startSidecar();
}
