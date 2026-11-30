import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XSWARM_BIN } from '../lib/paths.mjs';
import { readMessages, readRoster } from '../lib/board.mjs';
import { summarizeCodexLines } from '../lib/codex_events.mjs';

function waitUntil(predicate, timeoutMs = 8000, intervalMs = 50) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const val = predicate();
        if (val) return resolve(val);
      } catch {}
      if (Date.now() - start > timeoutMs) {
        return reject(new Error('Timed out waiting for condition'));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function createMockCodex(dir) {
  const binPath = join(dir, 'mock-codex');
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const prompt = readFileSync(0, 'utf-8');
const isResume = args[0] === 'exec' && args[1] === 'resume';
const oIdx = args.indexOf('-o');
const outFile = oIdx >= 0 ? args[oIdx + 1] : '';
const agent = process.env.XSWARM_AGENT || 'unknown';
const logTrace = process.env.MOCK_CODEX_TRACE;
if (logTrace) {
  appendFileSync(logTrace, JSON.stringify({ agent, isResume, args, cwd: process.cwd(), prompt }) + '\\n');
}

const threadId = isResume ? args[args.length - 2] : '01999999-1111-7111-8111-000000000001';

// Simulate pre-turn deprecation warning (must NOT count as error).
console.log(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'warn_0', type: 'error', message: 'deprecated flag notice' } }));
console.log(JSON.stringify({ type: 'turn.started' }));
if (prompt.includes('SLOW_TURN')) {
  await new Promise((r) => setTimeout(r, 250));
}
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'cmd_1', type: 'command_execution', command: 'echo hello', exit_code: 0 } }));

if (prompt.includes('TRIGGER_FAIL')) {
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: '429 rate limit exceeded' } }));
  process.exit(1);
}

if (prompt.includes('USE_DIRECT_POST')) {
  execFileSync('xswarm', ['post', '@coordinator [done] posted directly from codex'], { stdio: 'inherit' });
  const text = 'already posted via xswarm';
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text } }));
  if (outFile) writeFileSync(outFile, text, 'utf-8');
  console.log(JSON.stringify({ type: 'turn.completed' }));
  process.exit(0);
}

if (prompt.includes('HANDOFF_TO_REVIEWER')) {
  const text = '@reviewer please check my patch';
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text } }));
  if (outFile) writeFileSync(outFile, text, 'utf-8');
  console.log(JSON.stringify({ type: 'turn.completed' }));
  process.exit(0);
}

const reply = isResume
  ? '[done] resumed turn ok for ' + agent
  : '[done] initial turn ok for ' + agent;
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text: reply } }));
if (outFile) writeFileSync(outFile, reply, 'utf-8');
console.log(JSON.stringify({ type: 'turn.completed' }));
`;
  writeFileSync(binPath, script, 'utf-8');
  chmodSync(binPath, 0o755);
  return binPath;
}

function initTempGitRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('summarizeCodexLines ignores pre-turn deprecation warnings and extracts live activity + errors', () => {
  const activeLines = [
    JSON.stringify({ type: 'thread.started', thread_id: 'tid-1' }),
    JSON.stringify({ type: 'item.completed', item: { id: 'w0', type: 'error', message: 'deprecated config' } }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'npm test' } }),
  ];
  const s1 = summarizeCodexLines(activeLines, activeLines.length, 1000);
  assert.equal(s1.idle, false);
  assert.equal(s1.activity, 'Run npm test');
  assert.equal(s1.activityKind, 'tool');
  assert.equal(s1.threadId, 'tid-1');
  assert.equal(s1.last.type, 'TURN_STARTED');

  const failedLines = [
    ...activeLines,
    JSON.stringify({ type: 'turn.failed', error: { message: '429 quota exceeded' } }),
  ];
  const s2 = summarizeCodexLines(failedLines, failedLines.length, 2000);
  assert.equal(s2.idle, true);
  assert.equal(s2.last.type, 'ERROR_MESSAGE');
  assert.match(s2.last.error, /429 quota/);
});

test('end-to-end Codex worker: exec -> auto-post -> resume -> direct xswarm post -> peer handoff -> worktree kill', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-codex-test-'));
  const repo = initTempGitRepo(root);
  const mockCodex = createMockCodex(root);
  const traceFile = join(root, 'trace.jsonl');
  const dataDir = join(root, 'swarms');
  const worktreesDir = join(root, 'worktrees');
  const swarmId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const swarmDir = join(dataDir, swarmId);
  const env = {
    ...process.env,
    ANTIGRAVITY_CONVERSATION_ID: swarmId,
    XSWARM_APP_DATA_DIR: root,
    XSWARM_DATA_DIR: dataDir,
    XSWARM_WORKTREES_DIR: worktreesDir,
    XSWARM_CODEX_BIN: mockCodex,
    MOCK_CODEX_TRACE: traceFile,
  };

  try {
    // 1. Add Codex worker in isolated git worktree (`share`).
    const added = JSON.parse(
      execFileSync(
        process.execPath,
        [XSWARM_BIN, 'add', '--engine', 'codex', '--name', 'coder', '--workspace', 'share', '--brief', 'Build feature', '--json'],
        { cwd: repo, env, encoding: 'utf-8' }
      )
    );
    const worktreePath = added.added[0].workspace;
    assert.ok(existsSync(worktreePath), 'worktree created');
    assert.notEqual(worktreePath, repo);

    // Wait for Turn 1 auto-post and session ID capture.
    await waitUntil(() => {
      const msgs = readMessages(swarmDir);
      const roster = readRoster(swarmDir);
      return (
        msgs.some((m) => m.agent === 'coder' && m.text.includes('initial turn ok')) &&
        roster?.members?.coder?.codex_session_id === '01999999-1111-7111-8111-000000000001' &&
        roster?.members?.coder?.wake_mode === 'mentions'
      );
    });

    // 2. Wake coder again — should use `codex exec resume <thread_id>` and direct `xswarm post` without duplicating.
    execFileSync(
      process.execPath,
      [XSWARM_BIN, 'post', '@coder USE_DIRECT_POST please'],
      { cwd: repo, env, encoding: 'utf-8' }
    );
    await waitUntil(() => {
      const msgs = readMessages(swarmDir);
      const roster = readRoster(swarmDir);
      return (
        msgs.some((m) => m.agent === 'coder' && m.text.includes('posted directly from codex')) &&
        roster?.members?.coder?.wake_mode === 'mentions'
      );
    });
    const coderPostsAfterDirect = readMessages(swarmDir).filter((m) => m.agent === 'coder');
    assert.equal(coderPostsAfterDirect.length, 2, 'should not auto-post when codex already posted directly');

    // Verify trace shows turn 1 = exec, turn 2 = resume with thread_id and writable_roots.
    const traces = readFileSync(traceFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(traces[0].isResume, false);
    assert.equal(traces[0].cwd, worktreePath);
    assert.equal(traces[1].isResume, true);
    assert.ok(traces[1].args.includes('01999999-1111-7111-8111-000000000001'));
    assert.ok(traces[1].args.some((a) => a.includes('sandbox_workspace_write.writable_roots')));

    // 3. Peer-to-peer Codex-to-Codex handoff.
    execFileSync(
      process.execPath,
      [XSWARM_BIN, 'add', '--engine', 'codex', '--name', 'reviewer', '--sandbox', 'read-only', '--brief', 'Wait for coder'],
      { cwd: repo, env, encoding: 'utf-8' }
    );
    await waitUntil(() => readRoster(swarmDir)?.members?.reviewer?.wake_mode === 'mentions');

    execFileSync(
      process.execPath,
      [XSWARM_BIN, 'post', '@coder HANDOFF_TO_REVIEWER'],
      { cwd: repo, env, encoding: 'utf-8' }
    );
    await waitUntil(() =>
      readMessages(swarmDir).some((m) => m.agent === 'reviewer' && m.text.includes('resumed turn ok for reviewer'))
    );

    // 4. Codex error surfaces cleanly to @coordinator.
    execFileSync(
      process.execPath,
      [XSWARM_BIN, 'post', '@coder TRIGGER_FAIL'],
      { cwd: repo, env, encoding: 'utf-8' }
    );
    await waitUntil(() =>
      readMessages(swarmDir).some((m) => m.agent === 'coder' && m.text.includes('[error]') && m.text.includes('429'))
    );

    // 5. Killing Codex worker removes its managed git worktree.
    execFileSync(process.execPath, [XSWARM_BIN, 'kill', 'coder'], { cwd: repo, env, encoding: 'utf-8' });
    assert.equal(existsSync(worktreePath), false, 'managed worktree removed on kill');

    // 6. Concurrent mid-turn wakeup + isolated `branch` clone cleanup.
    const slowAdded = JSON.parse(
      execFileSync(
        process.execPath,
        [XSWARM_BIN, 'add', '--engine', 'codex', '--name', 'slow', '--workspace', 'branch', '--brief', 'SLOW_TURN initial', '--json'],
        { cwd: repo, env, encoding: 'utf-8' }
      )
    );
    const clonePath = slowAdded.added[0].workspace;
    assert.ok(existsSync(clonePath), 'isolated clone created');
    // Post a follow-up mention while Turn 1 is still sleeping inside SLOW_TURN.
    await new Promise((r) => setTimeout(r, 70));
    execFileSync(
      process.execPath,
      [XSWARM_BIN, 'post', '@slow follow-up while busy'],
      { cwd: repo, env, encoding: 'utf-8' }
    );
    await waitUntil(() => {
      const slowPosts = readMessages(swarmDir).filter((m) => m.agent === 'slow');
      const roster = readRoster(swarmDir);
      return (
        slowPosts.some((m) => m.text.includes('initial turn ok for slow')) &&
        slowPosts.some((m) => m.text.includes('resumed turn ok for slow')) &&
        roster?.members?.slow?.wake_mode === 'mentions'
      );
    });
    execFileSync(process.execPath, [XSWARM_BIN, 'kill', 'slow'], { cwd: repo, env, encoding: 'utf-8' });
    assert.equal(existsSync(clonePath), false, 'isolated clone removed on kill');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
