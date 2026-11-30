import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
    const raw = readFileSync(join(dir, 'members.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function findSwarmForConversation(convId, appData = getAppDataDir()) {
  if (!convId || !isSafeId(convId)) return null;
  const root = getSwarmsRoot(appData);
  const ownDir = join(root, convId);
  const ownRoster = safeReadRoster(ownDir);
  if (ownRoster) {
    const member = Object.entries(ownRoster.members || {}).find(([, m]) => m?.conversation_id === convId)?.[0] || 'coordinator';
    return { swarmId: convId, swarmDir: ownDir, agent: member };
  }
  let entries = [];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  for (const id of entries) {
    if (!isSafeId(id)) continue;
    const dir = join(root, id);
    const roster = safeReadRoster(dir);
    if (!roster?.members) continue;
    const hit = Object.entries(roster.members).find(([, m]) => m?.conversation_id === convId);
    if (hit) return { swarmId: id, swarmDir: dir, agent: hit[0] };
  }
  return null;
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
      const roster = safeReadRoster(swarmDir);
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
