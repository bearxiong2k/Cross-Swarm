import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  ALL,
  MAIN,
  activeAt,
  channelOf,
  channelRegistry,
  channelsAt,
  controlOf,
  countsUnread,
  currentChannels,
  effectiveChannels,
  memberView,
  mentionsIn,
  seesIn,
  visibleUnread,
} from '../sidecars/cross_swarm_board/channels.mjs';
import { OPEN_BOARD_PILL, isProcessAlive } from './paths.mjs';

export const VALID_MEMBER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const VALID_CHANNEL_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_CHANNELS = new Set(['main', 'all', 'here']);
const COORDINATOR_DONE_RE = /^\[done\](?:\s|$)/i;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const READONLY_ERR_CODES = new Set(['EROFS', 'EACCES', 'EPERM']);

export function isCoordinatorDoneMessage(msg) {
  if (!msg || msg.agent !== 'coordinator' || controlOf(msg)) return false;
  return COORDINATOR_DONE_RE.test(String(msg.text || '').trim());
}

export function isReadOnlyFsError(err) {
  return Boolean(err && READONLY_ERR_CODES.has(err.code));
}

export function formatLocalTime(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export function withLock(swarmDir, fn) {
  mkdirSync(swarmDir, { recursive: true });
  const lockDir = join(swarmDir, '.lock');
  const start = Date.now();
  let delay = 5;
  while (true) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const s = statSync(lockDir);
        if (Date.now() - s.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - start > LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out acquiring swarm lock at ${lockDir}`);
      }
      sleepSync(delay);
      delay = Math.min(delay * 2, 100);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {}
  }
}

export function readRoster(swarmDir) {
  const path = join(swarmDir, 'members.json');
  if (!existsSync(path)) return null;
  try {
    const r = JSON.parse(readFileSync(path, 'utf-8'));
    if (!r || typeof r !== 'object') return null;
    return {
      title: typeof r.title === 'string' ? r.title : '',
      repo_root: typeof r.repo_root === 'string' ? r.repo_root : '',
      created_at: typeof r.created_at === 'string' ? r.created_at : '',
      closed: Boolean(r.closed),
      closed_at: typeof r.closed_at === 'string' ? r.closed_at : '',
      members: r.members && typeof r.members === 'object' ? r.members : {},
    };
  } catch {
    return null;
  }
}

export function writeRoster(swarmDir, roster) {
  mkdirSync(swarmDir, { recursive: true });
  const target = join(swarmDir, 'members.json');
  const tmp = join(swarmDir, `members.json.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  writeFileSync(tmp, JSON.stringify(roster, null, 2) + '\n', 'utf-8');
  renameSync(tmp, target);
}

export function readMessages(swarmDir) {
  const path = join(swarmDir, 'board.jsonl');
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf-8');
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m === 'object') out.push(m);
    } catch {
      // Skip partial trailing line.
    }
  }
  return out;
}

export function boardHead(msgs) {
  return msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;
}

function appendMessageUnlocked(swarmDir, msgs, { agent, text, channel, control }) {
  const seq = boardHead(msgs) + 1;
  const entry = {
    seq,
    agent,
    text: String(text ?? ''),
    time: formatLocalTime(),
    ...(channel && channel !== MAIN ? { channel } : {}),
    ...(control ? { control } : {}),
  };
  appendFileSync(join(swarmDir, 'board.jsonl'), JSON.stringify(entry) + '\n', 'utf-8');
  msgs.push(entry);
  return entry;
}

export function validateWorkerName(name) {
  if (typeof name !== 'string' || !VALID_MEMBER_NAME.test(name)) {
    throw new Error(
      `Invalid worker name "${name}". Must be lowercase, start with a-z/0-9, and contain up to 24 chars of a-z, 0-9, -, _.`
    );
  }
  if (name === 'all' || name === 'coordinator' || name.startsWith('coordinator-')) {
    throw new Error(`Worker name "${name}" is reserved.`);
  }
}

export function validateChannelName(channel) {
  if (typeof channel !== 'string' || !VALID_CHANNEL_NAME.test(channel) || RESERVED_CHANNELS.has(channel)) {
    throw new Error(
      `Invalid channel name "${channel}". Must match ^[a-z][a-z0-9-]{0,23}$ and cannot be main, all, or here.`
    );
  }
}

function ensureCoordinatorUnlocked(swarmDir, { coordinatorConvId = '', title = '', repoRoot = '', coordinatorModel = '' } = {}) {
  let roster = readRoster(swarmDir);
  if (!roster) {
    roster = {
      title: title || '',
      repo_root: repoRoot || process.cwd(),
      created_at: new Date().toISOString(),
      members: {
        coordinator: {
          conversation_id: coordinatorConvId || '',
          model: coordinatorModel || 'antigravity',
          role: 'coordinator',
          engine: 'antigravity',
          wake_mode: 'working',
          wait_since: 0,
          last_read_seq: 0,
          killed: false,
        },
      },
    };
    writeRoster(swarmDir, roster);
    if (!existsSync(join(swarmDir, 'board.jsonl'))) {
      writeFileSync(join(swarmDir, 'board.jsonl'), '', 'utf-8');
    }
    return roster;
  }
  let dirty = false;
  if (!roster.members.coordinator) {
    roster.members.coordinator = {
      conversation_id: coordinatorConvId || '',
      model: coordinatorModel || 'antigravity',
      role: 'coordinator',
      engine: 'antigravity',
      wake_mode: 'working',
      wait_since: 0,
      last_read_seq: 0,
      killed: false,
    };
    dirty = true;
  } else if (coordinatorConvId && !roster.members.coordinator.conversation_id) {
    roster.members.coordinator.conversation_id = coordinatorConvId;
    dirty = true;
  }
  if (repoRoot && !roster.repo_root) {
    roster.repo_root = repoRoot;
    dirty = true;
  }
  if (title && !roster.title) {
    roster.title = title;
    dirty = true;
  }
  if (dirty) writeRoster(swarmDir, roster);
  return roster;
}

export function initSwarm(swarmDir, opts = {}) {
  return withLock(swarmDir, () => {
    const roster = ensureCoordinatorUnlocked(swarmDir, opts);
    if (opts.title) {
      roster.title = opts.title;
      writeRoster(swarmDir, roster);
    }
    return { roster, open_board: OPEN_BOARD_PILL };
  });
}

export function setTitle(swarmDir, { title, coordinatorConvId, repoRoot } = {}) {
  if (!title || typeof title !== 'string') throw new Error('Title is required.');
  return withLock(swarmDir, () => {
    const roster = ensureCoordinatorUnlocked(swarmDir, { coordinatorConvId, repoRoot });
    roster.title = title.trim();
    writeRoster(swarmDir, roster);
    return { title: roster.title, open_board: OPEN_BOARD_PILL };
  });
}

/**
 * Checks whether a single message at `msgIndex` in `msgs` should wake `name`,
 * mirroring native swarm's mention & channel visibility rules via upstream
 * `channels.mjs`.
 */
export function shouldWakeMember(name, member, msgs, msgIndex, registry) {
  if (!member || member.killed) return false;
  const msg = msgs[msgIndex];
  if (!msg || !countsUnread(msg) || msg.agent === name) return false;
  const role = typeof member.role === 'string' ? member.role : 'worker';
  const stored = currentChannels(name, Array.isArray(member.channels) ? member.channels : null, msgs);
  const sets = channelsAt(name, stored, msgs);
  const effSet = effectiveChannels(role, sets[msgIndex], name);
  const active = activeAt(registry, msgs)[msgIndex];
  if (member.wake_mode === 'anything') {
    return seesIn(name, effSet, msg, active);
  }
  return mentionsIn(msg.text, name, effSet, active);
}

/**
 * Returns the active Codex member names that should wake for `msgs[msgIndex]`.
 */
export function findCodexToWakeForMessage(roster, msgs, msgIndex, registry, excludeAgent = '') {
  const out = [];
  for (const [mName, m] of Object.entries(roster?.members || {})) {
    if (mName === excludeAgent || !m || m.killed || m.engine !== 'codex') continue;
    if (shouldWakeMember(mName, m, msgs, msgIndex, registry)) {
      out.push(mName);
    }
  }
  return out;
}

/**
 * Returns unread messages after `since` that should wake `name` (used by both
 * `waiter.mjs` and `codex_runner.mjs`).
 */
export function findWakeMessages(name, member, msgs, since, { mentionsOnly = true } = {}) {
  if (!member || member.killed) return [];
  const registry = channelRegistry(msgs);
  const role = typeof member.role === 'string' ? member.role : 'worker';
  const stored = currentChannels(name, Array.isArray(member.channels) ? member.channels : null, msgs);
  const sets = channelsAt(name, stored, msgs);
  const active = activeAt(registry, msgs);
  const out = [];
  for (let i = 0; i < msgs.length; i++) {
    const msg = msgs[i];
    const seq = Number(msg.seq) || 0;
    if (seq <= since) continue;
    if (!countsUnread(msg) || msg.agent === name) continue;
    const effSet = effectiveChannels(role, sets[i], name);
    const matches = mentionsOnly
      ? mentionsIn(msg.text, name, effSet, active[i])
      : seesIn(name, effSet, msg, active[i]);
    if (matches) out.push(msg);
  }
  return out;
}

export function addMembers(
  swarmDir,
  {
    swarmId,
    coordinatorConvId = '',
    repoRoot = process.cwd(),
    addedBy = 'coordinator',
    name,
    engine = 'codex',
    model = '',
    brief = '',
    tasks = [],
    n = 0,
    workspaceMode = 'inherit',
    workspaceResolver = null,
    createManagedWorkspace = engine === 'codex',
    sandbox = 'workspace-write',
    channels = [],
    codexConfig = [],
  } = {}
) {
  if (!name) throw new Error('--name is required.');
  if (engine !== 'codex' && engine !== 'antigravity') {
    throw new Error(`Invalid --engine "${engine}". Expected "codex" or "antigravity".`);
  }
  if (!brief || !brief.trim()) throw new Error('--brief is required.');

  const taskList = Array.isArray(tasks) && tasks.length > 0 ? tasks : null;
  const count = taskList ? taskList.length : Number.isInteger(n) && n > 1 ? n : 1;
  const targets = [];
  if (taskList || (Number.isInteger(n) && n > 1)) {
    for (let i = 0; i < count; i++) {
      const workerName = `${name}-${i + 1}`;
      validateWorkerName(workerName);
      const workerBrief = taskList ? `${brief.trim()}\n\nAssigned slice: ${taskList[i]}` : brief.trim();
      targets.push({ workerName, workerBrief });
    }
  } else {
    validateWorkerName(name);
    targets.push({ workerName: name, workerBrief: brief.trim() });
  }

  return withLock(swarmDir, () => {
    const roster = ensureCoordinatorUnlocked(swarmDir, { coordinatorConvId, repoRoot });
    const msgs = readMessages(swarmDir);
    const registry = channelRegistry(msgs);
    const regByName = new Map(registry.map((c) => [c.name, c]));

    const adder = roster.members[addedBy];
    if (!adder || adder.killed) {
      throw new Error(`Caller "${addedBy}" is not an active member of this swarm.`);
    }

    let memberChannels = null;
    if (Array.isArray(channels) && channels.length > 0) {
      const clean = [...new Set(channels.map((c) => String(c).trim().toLowerCase()).filter(Boolean))];
      for (const ch of clean) {
        if (ch === MAIN) continue;
        const entry = regByName.get(ch);
        if (!entry) throw new Error(`Unknown channel "#${ch}". Create it first with: xswarm channel create ${ch}`);
        if (entry.archived) throw new Error(`Channel "#${ch}" is archived.`);
      }
      memberChannels = clean.filter((c) => c !== MAIN);
    } else if (addedBy !== 'coordinator' && Array.isArray(adder.channels) && adder.channels.length > 0) {
      // Mirrors native swarm: helper added by a worker inherits its adder's channels.
      memberChannels = [...adder.channels];
    }

    for (const t of targets) {
      if (roster.members[t.workerName]) {
        const state = roster.members[t.workerName].killed ? 'killed (names cannot be reused)' : 'already exists';
        throw new Error(`Member "${t.workerName}" ${state}.`);
      }
    }

    const postChannel = memberChannels && memberChannels.length > 0 ? memberChannels[0] : MAIN;
    const effectiveRepoRoot = roster.repo_root || repoRoot;
    const added = [];

    for (const t of targets) {
      let ws = { workspaceMode, workspace: effectiveRepoRoot, branch: '' };
      let managedWorkspace = false;
      if (createManagedWorkspace && workspaceResolver) {
        ws = workspaceResolver({
          repoRoot: effectiveRepoRoot,
          swarmId,
          name: t.workerName,
          mode: workspaceMode,
        });
        managedWorkspace = ws.workspaceMode === 'share' || ws.workspaceMode === 'branch';
      }

      const post = appendMessageUnlocked(swarmDir, msgs, {
        agent: addedBy,
        text: `@${t.workerName} ${t.workerBrief}`,
        channel: postChannel,
      });

      const displayModel =
        engine === 'codex'
          ? model
            ? `codex · ${model}`
            : 'codex'
          : model || 'inherit';

      roster.members[t.workerName] = {
        conversation_id: '',
        model: displayModel,
        raw_model: model || '',
        role: 'worker',
        engine,
        added_by: addedBy,
        wake_mode: engine === 'codex' ? 'working' : 'working',
        wait_since: 0,
        last_read_seq: post.seq,
        initial_brief_seq: post.seq,
        initial_brief: t.workerBrief,
        initial_dispatched: engine !== 'codex',
        killed: false,
        workspace_mode: ws.workspaceMode || workspaceMode,
        workspace: ws.workspace || effectiveRepoRoot,
        ...(managedWorkspace ? { managed_workspace: true } : {}),
        ...(ws.branch ? { branch: ws.branch } : {}),
        ...(engine === 'codex' ? { sandbox, codex_config: codexConfig || [], codex_session_id: '', codex_pid: 0 } : {}),
        ...(memberChannels && memberChannels.length > 0 ? { channels: memberChannels } : {}),
        updated_at: new Date().toISOString(),
      };

      added.push({
        name: t.workerName,
        engine,
        model: displayModel,
        workspace_mode: ws.workspaceMode || workspaceMode,
        workspace: ws.workspace || effectiveRepoRoot,
        managed_workspace: managedWorkspace,
        branch: ws.branch || '',
        brief_seq: post.seq,
        brief: t.workerBrief,
        channel: postChannel,
        channels: memberChannels ? [...memberChannels] : [],
      });
    }

    adder.last_read_seq = boardHead(msgs);
    if (roster.closed) {
      roster.closed = false;
      roster.closed_at = '';
    }
    writeRoster(swarmDir, roster);

    return {
      swarm_id: swarmId,
      added,
      head: boardHead(msgs),
      open_board: OPEN_BOARD_PILL,
    };
  });
}

export function joinMember(swarmDir, { name, conversationId, model } = {}) {
  if (!name) throw new Error('--name is required for join.');
  return withLock(swarmDir, () => {
    const roster = readRoster(swarmDir);
    if (!roster || !roster.members[name]) {
      throw new Error(`Member "${name}" not found in swarm roster.`);
    }
    const m = roster.members[name];
    if (m.killed) throw new Error(`Member "${name}" has been killed.`);
    if (conversationId) m.conversation_id = conversationId;
    if (model) m.model = model;
    m.wake_mode = 'working';
    m.updated_at = new Date().toISOString();
    writeRoster(swarmDir, roster);
    return { name, conversation_id: m.conversation_id, last_read_seq: m.last_read_seq || 0 };
  });
}

export function postMessage(swarmDir, { agent = 'coordinator', text, channel = '' } = {}) {
  if (!text || !String(text).trim()) throw new Error('Message text cannot be empty.');
  return withLock(swarmDir, () => {
    const roster = readRoster(swarmDir);
    if (!roster) throw new Error('Swarm has not been initialized yet.');
    const sender = roster.members[agent];
    if (!sender) throw new Error(`Unknown member "${agent}".`);
    if (sender.killed) throw new Error(`Member "${agent}" has been killed and cannot post.`);

    const msgs = readMessages(swarmDir);
    const registry = channelRegistry(msgs);
    const regByName = new Map(registry.map((c) => [c.name, c]));

    let targetChannel = channel ? String(channel).trim().toLowerCase() : '';
    if (!targetChannel) {
      const current = currentChannels(agent, Array.isArray(sender.channels) ? sender.channels : null, msgs);
      const first = Array.isArray(current) ? current.find((c) => c && c !== ALL && c !== MAIN) : '';
      targetChannel = first || MAIN;
    }
    if (targetChannel !== MAIN) {
      const ch = regByName.get(targetChannel);
      if (!ch) throw new Error(`Unknown channel "#${targetChannel}".`);
      if (ch.archived) throw new Error(`Channel "#${targetChannel}" is archived.`);
    }

    const msg = appendMessageUnlocked(swarmDir, msgs, {
      agent,
      text: String(text).trim(),
      channel: targetChannel,
    });
    const msgIdx = msgs.length - 1;

    // Only advance the sender's read cursor if no unread posts from other
    // members intervened since its last read; otherwise keep the cursor before
    // those posts so the sender is still woken for them.
    if ((Number(sender.last_read_seq) || 0) === msg.seq - 1) {
      sender.last_read_seq = msg.seq;
    }
    sender.updated_at = new Date().toISOString();

    if (agent === 'coordinator' && roster.closed && !isCoordinatorDoneMessage(msg)) {
      roster.closed = false;
      roster.closed_at = '';
    }

    const codexToWake = findCodexToWakeForMessage(roster, msgs, msgIdx, registry, agent);

    writeRoster(swarmDir, roster);
    return { message: msg, codexToWake, head: msg.seq };
  });
}

function readBoardUnlocked(swarmDir, { agent = 'coordinator', since = 0, channel = '', seq = 0, limit = 0 } = {}) {
  const roster = readRoster(swarmDir);
  if (!roster) throw new Error('Swarm has not been initialized yet.');
  const m = roster.members[agent];
  if (!m) throw new Error(`Unknown member "${agent}".`);

  const msgs = readMessages(swarmDir);
  const registry = channelRegistry(msgs);
  const head = boardHead(msgs);

  let filtered;
  if (channel === ALL) {
    filtered = msgs.filter((msg) => !controlOf(msg));
  } else if (channel) {
    const chName = String(channel).trim().toLowerCase();
    filtered = msgs.filter((msg) => !controlOf(msg) && channelOf(msg) === chName);
  } else {
    const role = typeof m.role === 'string' ? m.role : 'worker';
    const current = currentChannels(agent, Array.isArray(m.channels) ? m.channels : null, msgs);
    const { visible } = memberView(agent, role, current, msgs, registry);
    filtered = msgs.filter((msg, i) => visible[i] && !controlOf(msg));
  }

  if (seq > 0) {
    filtered = filtered.filter((msg) => (Number(msg.seq) || 0) === seq);
  } else {
    filtered = filtered.filter((msg) => (Number(msg.seq) || 0) > since);
  }

  let truncated = false;
  if (limit > 0 && filtered.length > limit) {
    filtered = filtered.slice(0, limit);
    truncated = true;
  }

  return { roster, member: m, head, messages: filtered, channels: registry, truncated };
}

export function readBoard(
  swarmDir,
  { agent = 'coordinator', since = 0, channel = '', seq = 0, limit = 0, updateCursor = true } = {}
) {
  const specificChannel = Boolean(channel && channel !== ALL);
  const shouldUpdateCursor = Boolean(updateCursor) && !(seq > 0) && !specificChannel;

  if (!shouldUpdateCursor) {
    const res = readBoardUnlocked(swarmDir, { agent, since, channel, seq, limit });
    return {
      head: res.head,
      messages: res.messages,
      channels: res.channels,
      ...(res.truncated ? { truncated: true } : {}),
    };
  }

  try {
    return withLock(swarmDir, () => {
      const res = readBoardUnlocked(swarmDir, { agent, since, channel, seq, limit });
      const targetSeq = res.truncated
        ? (res.messages.length ? Number(res.messages[res.messages.length - 1].seq) || 0 : 0)
        : res.head;
      if (targetSeq > (Number(res.member.last_read_seq) || 0)) {
        res.member.last_read_seq = targetSeq;
        res.member.updated_at = new Date().toISOString();
        writeRoster(swarmDir, res.roster);
      }
      return {
        head: res.head,
        messages: res.messages,
        channels: res.channels,
        ...(res.truncated ? { truncated: true } : {}),
      };
    });
  } catch (err) {
    // Allow read-only sandboxes (e.g. `codex --sandbox read-only`) to read
    // the board without failing on `.lock` creation or cursor persistence.
    if (!isReadOnlyFsError(err)) throw err;
    const res = readBoardUnlocked(swarmDir, { agent, since, channel, seq, limit });
    return {
      head: res.head,
      messages: res.messages,
      channels: res.channels,
      cursor_updated: false,
      ...(res.truncated ? { truncated: true } : {}),
    };
  }
}

export function channelOp(swarmDir, { agent = 'coordinator', op, channel = '', topic = '', targetName = '' } = {}) {
  return withLock(swarmDir, () => {
    const roster = readRoster(swarmDir);
    if (!roster) throw new Error('Swarm has not been initialized yet.');
    const actor = roster.members[agent];
    if (!actor || actor.killed) throw new Error(`Unknown or killed member "${agent}".`);

    const msgs = readMessages(swarmDir);
    const registry = channelRegistry(msgs);
    const regByName = new Map(registry.map((c) => [c.name, c]));

    if (op === 'list') {
      const out = registry.map((ch) => {
        let subscribers = 0;
        for (const [mName, m] of Object.entries(roster.members)) {
          if (!m || m.killed) continue;
          const cur = currentChannels(mName, Array.isArray(m.channels) ? m.channels : null, msgs);
          const eff = effectiveChannels(m.role || 'worker', cur, mName);
          if (eff.includes(ALL) || eff.includes(ch.name)) subscribers++;
        }
        return { ...ch, subscribers };
      });
      return { channels: out };
    }

    const chName = String(channel || '').trim().toLowerCase();
    if (op === 'create') {
      validateChannelName(chName);
      if (regByName.has(chName)) throw new Error(`Channel "#${chName}" already exists.`);
      const msg = appendMessageUnlocked(swarmDir, msgs, {
        agent,
        text: `created #${chName}${topic ? ` — ${topic}` : ''}`,
        channel: chName,
        control: { op: 'create', channel: chName, topic: String(topic || '') },
      });
      actor.last_read_seq = msg.seq;
      writeRoster(swarmDir, roster);
      return { op, channel: chName, topic: String(topic || ''), seq: msg.seq };
    }

    if (op === 'archive') {
      const entry = regByName.get(chName);
      if (!entry) throw new Error(`Unknown channel "#${chName}".`);
      if (entry.archived) throw new Error(`Channel "#${chName}" is already archived.`);
      const msg = appendMessageUnlocked(swarmDir, msgs, {
        agent,
        text: `archived #${chName}`,
        channel: chName,
        control: { op: 'archive', channel: chName },
      });
      actor.last_read_seq = msg.seq;
      writeRoster(swarmDir, roster);
      return { op, channel: chName, seq: msg.seq };
    }

    if (op === 'subscribe' || op === 'unsubscribe') {
      const entry = regByName.get(chName);
      if (!entry) throw new Error(`Unknown channel "#${chName}".`);
      if (op === 'subscribe' && entry.archived) throw new Error(`Channel "#${chName}" is archived.`);
      const target = targetName || agent;
      const member = roster.members[target];
      if (!member || member.killed) throw new Error(`Member "${target}" not found or killed.`);
      if (agent !== 'coordinator' && target !== agent && member.added_by !== agent) {
        throw new Error(`Member "${agent}" cannot modify channels of "${target}".`);
      }

      const prevStored = currentChannels(target, Array.isArray(member.channels) ? member.channels : null, msgs);
      const prevArr = Array.isArray(prevStored) ? [...prevStored] : [];
      let nextArr;
      if (op === 'subscribe') {
        nextArr = prevArr.includes(chName) ? prevArr : [...prevArr, chName];
      } else {
        nextArr = prevArr.filter((c) => c !== chName);
      }

      member.channels = nextArr;
      member.updated_at = new Date().toISOString();

      const msg = appendMessageUnlocked(swarmDir, msgs, {
        agent,
        text: `${op}d @${target} ${op === 'subscribe' ? 'to' : 'from'} #${chName}`,
        channel: chName,
        control: {
          op,
          channel: chName,
          members: [target],
          prev: { [target]: prevStored },
          next: { [target]: nextArr },
        },
      });
      actor.last_read_seq = msg.seq;
      writeRoster(swarmDir, roster);
      return { op, channel: chName, member: target, channels: nextArr, seq: msg.seq };
    }

    throw new Error(`Unknown channel op "${op}". Use create, subscribe, unsubscribe, list, or archive.`);
  });
}

export function closeSwarm(swarmDir, { agent = 'coordinator', summary = '' } = {}) {
  if (agent !== 'coordinator') {
    throw new Error('Only the coordinator may close the swarm.');
  }
  return withLock(swarmDir, () => {
    const roster = readRoster(swarmDir);
    if (!roster) throw new Error('Swarm has not been initialized yet.');
    const msgs = readMessages(swarmDir);

    let message = null;
    const trimmed = String(summary || '').trim();
    if (trimmed) {
      const text = COORDINATOR_DONE_RE.test(trimmed) ? trimmed : `[done] ${trimmed}`;
      message = appendMessageUnlocked(swarmDir, msgs, {
        agent: 'coordinator',
        text,
        channel: MAIN,
      });
      if (roster.members.coordinator) {
        roster.members.coordinator.last_read_seq = message.seq;
        roster.members.coordinator.updated_at = new Date().toISOString();
      }
    }

    roster.closed = true;
    roster.closed_at = new Date().toISOString();

    const codexWorkers = [];
    const antigravityWorkers = [];
    for (const [name, m] of Object.entries(roster.members)) {
      if (!m || m.killed || name === 'coordinator') continue;
      if (m.engine === 'codex') {
        codexWorkers.push({ name, codex_pid: Number(m.codex_pid) || 0 });
        if (m.codex_pid) m.codex_pid = 0;
      } else {
        antigravityWorkers.push({
          name,
          conversation_id: m.conversation_id || '',
          spawn_via: m.spawn_via || 'subagent',
          wait_pid: Number(m.wait_pid) || 0,
        });
      }
    }

    writeRoster(swarmDir, roster);
    return {
      closed: true,
      head: boardHead(msgs),
      message,
      codexWorkers,
      antigravityWorkers,
      open_board: OPEN_BOARD_PILL,
    };
  });
}

export function killMembers(swarmDir, { agent = 'coordinator', name } = {}) {
  if (!name) throw new Error('Member name is required.');
  if (name === 'coordinator') throw new Error('Cannot kill coordinator.');
  return withLock(swarmDir, () => {
    const roster = readRoster(swarmDir);
    if (!roster) throw new Error('Swarm has not been initialized yet.');
    const prefixRe = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+$`);
    const matches = Object.keys(roster.members).filter((k) => k === name || prefixRe.test(k));
    if (!matches.length) throw new Error(`No member matching "${name}".`);

    const killed = [];
    for (const k of matches) {
      const m = roster.members[k];
      if (!m || m.killed) continue;
      if (agent !== 'coordinator' && m.added_by !== agent) {
        throw new Error(`Member "${agent}" may only kill helpers it added (not "${k}").`);
      }
      const snapshot = { name: k, ...m };
      m.killed = true;
      m.wake_mode = '';
      m.codex_pid = 0;
      m.wait_pid = 0;
      m.updated_at = new Date().toISOString();
      killed.push(snapshot);
    }
    writeRoster(swarmDir, roster);
    return { repo_root: roster.repo_root || '', killed };
  });
}

export function removeMembers(swarmDir, names) {
  if (!Array.isArray(names) || names.length === 0) return;
  return withLock(swarmDir, () => {
    const roster = readRoster(swarmDir);
    if (!roster) return;
    let changed = false;
    for (const name of names) {
      if (roster.members[name]) {
        delete roster.members[name];
        changed = true;
      }
    }
    if (changed) writeRoster(swarmDir, roster);
  });
}

export function updateMemberFields(swarmDir, name, updater) {
  return withLock(swarmDir, () => {
    const roster = readRoster(swarmDir);
    if (!roster || !roster.members[name]) return null;
    const m = roster.members[name];
    if (typeof updater === 'function') updater(m, roster);
    else Object.assign(m, updater);
    m.updated_at = new Date().toISOString();
    writeRoster(swarmDir, roster);
    return m;
  });
}

export function getStatus(swarmDir) {
  const roster = readRoster(swarmDir);
  if (!roster) throw new Error('Swarm has not been initialized yet.');
  const msgs = readMessages(swarmDir);
  const head = boardHead(msgs);
  const registry = channelRegistry(msgs);

  const postCounts = new Map();
  for (const msg of msgs) {
    if (controlOf(msg)) continue;
    postCounts.set(msg.agent, (postCounts.get(msg.agent) || 0) + 1);
  }

  const members = Object.entries(roster.members)
    .map(([name, m]) => {
      const last = Number(m.last_read_seq) || 0;
      const role = typeof m.role === 'string' ? m.role : 'worker';
      const cur = currentChannels(name, Array.isArray(m.channels) ? m.channels : null, msgs);
      const unread = registry.length
        ? visibleUnread(name, role, cur, msgs, last, registry)
        : Math.max(0, head - last);

      let state;
      const waitPid = Number(m.wait_pid) || 0;
      const waitAlive = waitPid > 0 ? isProcessAlive(waitPid) : false;
      if (m.killed) {
        state = 'killed';
      } else if (m.engine === 'codex') {
        state = isProcessAlive(m.codex_pid) ? 'working' : 'waiting';
      } else if (m.wake_mode === 'mentions' || m.wake_mode === 'anything') {
        state = waitPid > 0 && !waitAlive ? 'stopped' : 'waiting';
      } else {
        state = 'working';
      }

      return {
        name,
        role,
        engine: m.engine || 'antigravity',
        model: m.model || '',
        state,
        wake_mode: m.wake_mode || '',
        unread,
        posts: postCounts.get(name) || 0,
        last_read_seq: last,
        workspace_mode: m.workspace_mode || 'inherit',
        workspace: m.workspace || roster.repo_root || '',
        ...(m.branch ? { branch: m.branch } : {}),
        ...(m.spawn_via ? { spawn_via: m.spawn_via } : {}),
        ...(m.conversation_id ? { conversation_id: m.conversation_id } : {}),
        ...(m.codex_session_id ? { codex_session_id: m.codex_session_id } : {}),
        ...(waitPid > 0 ? { wait_pid: waitPid, wait_alive: waitAlive } : {}),
        ...(registry.length ? { channels: effectiveChannels(role, cur, name) } : {}),
      };
    })
    .sort((a, b) => (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name));

  return {
    title: roster.title || '',
    head,
    closed: Boolean(roster.closed),
    repo_root: roster.repo_root || '',
    channels: registry,
    members,
    open_board: OPEN_BOARD_PILL,
  };
}
