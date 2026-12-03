import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BOARD_DIR = join(PLUGIN_ROOT, 'sidecars', 'cross_swarm_board');
export const XSWARM_BIN = join(PLUGIN_ROOT, 'bin', 'xswarm');
export const OPEN_BOARD_PILL = '[Cross-Swarm](sidecar://cross-swarm/cross_swarm_board/)';

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && !id.includes('..');
}

export function getAppDataDir() {
  if (process.env.XSWARM_APP_DATA_DIR) return process.env.XSWARM_APP_DATA_DIR;
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) return process.env.ANTIGRAVITY_APP_DATA_DIR;
  const execData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execData) {
    for (let d = execData; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') return dirname(d);
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

export function getSwarmsRoot(appData = getAppDataDir()) {
  if (process.env.XSWARM_DATA_DIR) return process.env.XSWARM_DATA_DIR;
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return join(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'swarms');
  }
  return join(appData, 'sidecar_data', 'cross-swarm', 'cross_swarm_board', 'data', 'swarms');
}

export function getWorktreesRoot(appData = getAppDataDir()) {
  if (process.env.XSWARM_WORKTREES_DIR) return process.env.XSWARM_WORKTREES_DIR;
  return join(appData, 'worktrees', 'cross-swarm');
}

export function getSwarmDir(swarmId, appData = getAppDataDir()) {
  if (!isSafeId(swarmId)) {
    throw new Error(`Invalid swarm id: ${JSON.stringify(swarmId)}`);
  }
  return join(getSwarmsRoot(appData), swarmId);
}

function safeReadRoster(dir) {
  try {
    const p = join(dir, 'members.json');
    const raw = readFileSync(p, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(p).mtimeMs;
    } catch {}
    return { roster: parsed, mtimeMs };
  } catch {
    return null;
  }
}

export function swarmSortTimestamp(roster, mtimeMs = 0) {
  let best = Number(mtimeMs) || 0;
  for (const ts of [roster?.created_at, roster?.closed_at]) {
    const ms = typeof ts === 'string' ? Date.parse(ts) : NaN;
    if (Number.isFinite(ms) && ms > best) best = ms;
  }
  for (const m of Object.values(roster?.members || {})) {
    const ms = typeof m?.updated_at === 'string' ? Date.parse(m.updated_at) : NaN;
    if (Number.isFinite(ms) && ms > best) best = ms;
  }
  return best;
}

export function roundNumberOf(swarmId, baseConvId) {
  if (swarmId === baseConvId) return 1;
  const prefix = `${baseConvId}-r`;
  if (!swarmId.startsWith(prefix)) return 0;
  const tail = swarmId.slice(prefix.length);
  return /^\d+$/.test(tail) ? Number(tail) : 0;
}

export function compareSwarmCandidates(a, b, convId) {
  // 1. Open (non-closed) swarms always beat closed swarms.
  if (Boolean(a.closed) !== Boolean(b.closed)) return a.closed ? 1 : -1;
  // 2. Higher round suffix for this conversation (e.g. -r2 over base) wins when timestamps tie.
  const ra = roundNumberOf(a.swarmId, convId);
  const rb = roundNumberOf(b.swarmId, convId);
  // 3. Newest created_at first, then latest activity timestamp, then round number.
  if (b.createdMs !== a.createdMs) return b.createdMs - a.createdMs;
  if (b.activityMs !== a.activityMs) return b.activityMs - a.activityMs;
  if (rb !== ra) return rb - ra;
  return b.swarmId.localeCompare(a.swarmId);
}

/**
 * Finds the best swarm for `convId` across all swarm directories:
 * prefers an active (open) swarm over closed rounds, and otherwise picks the
 * newest round for that conversation.
 */
export function findSwarmForConversation(convId, appData = getAppDataDir()) {
  if (!convId || !isSafeId(convId)) return null;
  const root = getSwarmsRoot(appData);
  let entries = [];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }

  const candidates = [];
  for (const id of entries) {
    if (!isSafeId(id)) continue;
    const dir = join(root, id);
    const loaded = safeReadRoster(dir);
    if (!loaded) continue;
    const { roster, mtimeMs } = loaded;
    const members = roster.members && typeof roster.members === 'object' ? roster.members : {};
    const hit = Object.entries(members).find(([, m]) => m?.conversation_id === convId);
    let agent = hit ? hit[0] : null;
    if (!agent && id === convId) {
      agent = 'coordinator';
    }
    if (!agent) continue;
    const createdMs = typeof roster.created_at === 'string' && Number.isFinite(Date.parse(roster.created_at))
      ? Date.parse(roster.created_at)
      : mtimeMs;
    candidates.push({
      swarmId: id,
      swarmDir: dir,
      agent,
      closed: Boolean(roster.closed),
      createdMs,
      activityMs: swarmSortTimestamp(roster, mtimeMs),
    });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => compareSwarmCandidates(a, b, convId));
  const best = candidates[0];
  return {
    swarmId: best.swarmId,
    swarmDir: best.swarmDir,
    agent: best.agent,
    closed: best.closed,
  };
}

export function nextRoundSwarmId(convId, appData = getAppDataDir()) {
  const root = getSwarmsRoot(appData);
  let maxRound = 1;
  try {
    for (const id of readdirSync(root)) {
      const r = roundNumberOf(id, convId);
      if (r > maxRound) maxRound = r;
    }
  } catch {}
  let next = maxRound + 1;
  while (existsSync(join(root, `${convId}-r${next}`))) {
    next++;
  }
  return `${convId}-r${next}`;
}

export function resolveCallerContext({ swarmId, agent, allowCreate = false } = {}) {
  const appData = getAppDataDir();
  const explicitSwarm = swarmId || process.env.XSWARM_SWARM_ID || '';
  const explicitAgent = agent || process.env.XSWARM_AGENT || '';
  const convId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';

  if (explicitSwarm) {
    const swarmDir = getSwarmDir(explicitSwarm, appData);
    let resolvedAgent = explicitAgent;
    if (!resolvedAgent) {
      const loaded = safeReadRoster(swarmDir);
      const roster = loaded?.roster;
      if (convId && roster?.members) {
        resolvedAgent = Object.entries(roster.members).find(([, m]) => m?.conversation_id === convId)?.[0] || '';
      }
      if (!resolvedAgent) resolvedAgent = 'coordinator';
    }
    return { appData, swarmId: explicitSwarm, swarmDir, agent: resolvedAgent, convId };
  }

  if (convId) {
    const found = findSwarmForConversation(convId, appData);
    if (found) {
      // When the coordinator starts a new swarm (`init`/`title`/`add`) in a
      // conversation whose previous round is already closed, automatically
      // open a fresh round (`<conv>-r2`, `<conv>-r3`, ...) instead of mixing
      // into the closed board.
      if (allowCreate && found.closed && found.agent === 'coordinator' && (!explicitAgent || explicitAgent === 'coordinator')) {
        const nextId = nextRoundSwarmId(convId, appData);
        return {
          appData,
          swarmId: nextId,
          swarmDir: getSwarmDir(nextId, appData),
          agent: explicitAgent || 'coordinator',
          convId,
        };
      }
      return {
        appData,
        swarmId: found.swarmId,
        swarmDir: found.swarmDir,
        agent: explicitAgent || found.agent,
        convId,
      };
    }
    if (allowCreate) {
      return {
        appData,
        swarmId: convId,
        swarmDir: getSwarmDir(convId, appData),
        agent: explicitAgent || 'coordinator',
        convId,
      };
    }
  }

  throw new Error(
    'Could not determine active swarm. Pass --swarm <id> (or set XSWARM_SWARM_ID / ANTIGRAVITY_CONVERSATION_ID).'
  );
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function existsSafe(p) {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
}
