import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { getWorktreesRoot } from './paths.mjs';

export function findGitRoot(cwd = process.cwd()) {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function hasHeadCommit(repoRoot) {
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function shortId(swarmId) {
  return String(swarmId || 'swarm').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'swarm';
}

export function createCodexWorkspace({ repoRoot, swarmId, name, mode = 'inherit', appData }) {
  if (!mode || mode === 'inherit') {
    return { workspaceMode: 'inherit', workspace: repoRoot, branch: '' };
  }
  if (mode !== 'share' && mode !== 'branch') {
    throw new Error(`Unsupported workspace mode "${mode}". Use inherit, share, or branch.`);
  }
  const gitRoot = findGitRoot(repoRoot);
  if (!gitRoot) {
    throw new Error(`Workspace mode "${mode}" requires a git repository (not found at ${repoRoot}).`);
  }
  if (!hasHeadCommit(gitRoot)) {
    throw new Error(`Workspace mode "${mode}" requires at least one git commit (HEAD is unborn in ${gitRoot}).`);
  }

  const root = getWorktreesRoot(appData);
  const target = join(root, swarmId, name);
  if (existsSync(target)) {
    throw new Error(`Workspace target already exists: ${target}`);
  }
  mkdirSync(dirname(target), { recursive: true });

  const branch = `xswarm/${shortId(swarmId)}/${name}`;

  if (mode === 'share') {
    execFileSync('git', ['worktree', 'add', '-B', branch, target, 'HEAD'], {
      cwd: gitRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { workspaceMode: 'share', workspace: realpathSync(target), branch };
  }

  // mode === 'branch': fully isolated local clone.
  execFileSync('git', ['clone', '--local', '--no-hardlinks', gitRoot, target], {
    cwd: gitRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  execFileSync('git', ['checkout', '-B', branch, 'HEAD'], {
    cwd: target,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { workspaceMode: 'branch', workspace: realpathSync(target), branch };
}

function isInsideManagedWorktrees(targetPath, appData) {
  const root = getWorktreesRoot(appData);
  if (!existsSync(root) || !existsSync(targetPath)) return false;
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(targetPath);
    const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    return realTarget.startsWith(prefix);
  } catch {
    return false;
  }
}

export function removeCodexWorkspace({ repoRoot, workspace, workspaceMode, appData }) {
  if (!workspace || !workspaceMode || workspaceMode === 'inherit') return false;
  if (!existsSync(workspace)) return false;
  if (!isInsideManagedWorktrees(workspace, appData)) {
    return false;
  }
  if (workspaceMode === 'share') {
    const gitRoot = repoRoot ? findGitRoot(repoRoot) : null;
    if (gitRoot) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', workspace], {
          cwd: gitRoot,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        return true;
      } catch {
        // Fall through to rmSync + prune.
      }
    }
    rmSync(workspace, { recursive: true, force: true });
    if (gitRoot) {
      try {
        execFileSync('git', ['worktree', 'prune'], {
          cwd: gitRoot,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
      } catch {}
    }
    return true;
  }

  if (workspaceMode === 'branch') {
    rmSync(workspace, { recursive: true, force: true });
    return true;
  }
  return false;
}
