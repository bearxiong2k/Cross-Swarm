import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addMembers,
  channelOp,
  closeSwarm,
  getStatus,
  initSwarm,
  joinMember,
  killMembers,
  postMessage,
  readBoard,
  setTitle,
  updateMemberFields,
} from '../lib/board.mjs';
import { channelMentions, mentions, mentionsOf } from '../sidecars/cross_swarm_board/channels.mjs';
import { XSWARM_BIN } from '../lib/paths.mjs';
import { waitForBoard } from '../lib/waiter.mjs';

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-board-test-'));
  const swarmDir = join(root, 'swarms', '11111111-1111-1111-1111-111111111111');
  return { root, swarmDir };
}

test('board lifecycle: init, title, add, numbered groups, channels, mentions, kill', () => {
  const { root, swarmDir } = makeTempEnv();
  try {
    initSwarm(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      coordinatorConvId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
    });
    setTitle(swarmDir, { title: 'Parser Rewrite' });

    // Create channel #parser.
    const created = channelOp(swarmDir, {
      agent: 'coordinator',
      op: 'create',
      channel: 'parser',
      topic: 'lexer and parser',
    });
    assert.equal(created.channel, 'parser');

    // Add single Codex worker on #parser and numbered Codex group on main.
    const addedParser = addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'parser',
      engine: 'codex',
      model: 'gpt-6.2-astra',
      channels: ['parser'],
      brief: 'Own src/parser.js',
    });
    assert.equal(addedParser.added.length, 1);
    assert.equal(addedParser.added[0].channel, 'parser');

    const addedGroup = addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'fix',
      engine: 'codex',
      tasks: ['Fix A', 'Fix B'],
      brief: 'Fix assigned case',
    });
    assert.deepEqual(
      addedGroup.added.map((a) => a.name),
      ['fix-1', 'fix-2']
    );

    // Add Antigravity verifier and bind conversation ID.
    addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'verifier',
      engine: 'antigravity',
      brief: 'Verify parser changes',
    });
    joinMember(swarmDir, {
      name: 'verifier',
      conversationId: '22222222-2222-2222-2222-222222222222',
      model: 'pro',
    });

    // @#parser wakes parser (subscribed) but not fix-1 / fix-2.
    const chPost = postMessage(swarmDir, {
      agent: 'coordinator',
      text: '@#parser is AST stable?',
    });
    assert.deepEqual(chPost.codexToWake, ['parser']);

    // @fix (group prefix) wakes both fix-1 and fix-2.
    const grpPost = postMessage(swarmDir, {
      agent: 'coordinator',
      text: '@fix please run tests',
    });
    assert.deepEqual(grpPost.codexToWake.sort(), ['fix-1', 'fix-2']);

    // @all wakes all active Codex workers.
    const allPost = postMessage(swarmDir, {
      agent: 'coordinator',
      text: '@all API frozen',
    });
    assert.deepEqual(allPost.codexToWake.sort(), ['fix-1', 'fix-2', 'parser']);

    // Visibility check: fix-1 does NOT see unmentioned posts inside #parser.
    postMessage(swarmDir, {
      agent: 'parser',
      text: 'internal parser note without mention',
    });
    const fixRead = readBoard(swarmDir, { agent: 'fix-1', since: 0 });
    assert.equal(
      fixRead.messages.some((m) => m.text.includes('internal parser note')),
      false
    );
    const coordRead = readBoard(swarmDir, { agent: 'coordinator', since: 0 });
    assert.equal(
      coordRead.messages.some((m) => m.text.includes('internal parser note')),
      true
    );

    // Killing group prefix kills both fix-1 and fix-2, and names cannot be reused.
    const k = killMembers(swarmDir, { name: 'fix' });
    assert.deepEqual(k.killed.map((m) => m.name).sort(), ['fix-1', 'fix-2']);
    assert.throws(() =>
      addMembers(swarmDir, {
        swarmId: '11111111-1111-1111-1111-111111111111',
        repoRoot: root,
        name: 'fix-1',
        engine: 'codex',
        brief: 'duplicate',
      })
    );

    const status = getStatus(swarmDir);
    assert.equal(status.title, 'Parser Rewrite');
    assert.equal(status.members.find((m) => m.name === 'fix-1').state, 'killed');
    assert.equal(status.members.find((m) => m.name === 'verifier').conversation_id, '22222222-2222-2222-2222-222222222222');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('waitForBoard wakes on matching mention and ignores unrelated posts', async () => {
  const { root, swarmDir } = makeTempEnv();
  try {
    initSwarm(swarmDir, { swarmId: '11111111-1111-1111-1111-111111111111', repoRoot: root });
    addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'alice',
      engine: 'antigravity',
      brief: 'Wait for work',
    });
    const st0 = getStatus(swarmDir);
    const waitPromise = waitForBoard(swarmDir, {
      agent: 'alice',
      since: st0.head,
      mentionsOnly: true,
      timeoutMs: 4000,
    });

    setTimeout(() => {
      postMessage(swarmDir, { agent: 'coordinator', text: 'unrelated status note' });
    }, 60);
    setTimeout(() => {
      postMessage(swarmDir, { agent: 'coordinator', text: '@alice wake up now' });
    }, 150);

    const res = await waitPromise;
    assert.equal(res.reason, 'message');
    assert.equal(res.messages.length, 1);
    assert.match(res.messages[0].text, /@alice wake up now/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI auto-resolves coordinator and joined Antigravity worker by ANTIGRAVITY_CONVERSATION_ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-cli-test-'));
  const dataDir = join(root, 'swarms');
  const coordConv = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const workerConv = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const baseEnv = {
    ...process.env,
    XSWARM_APP_DATA_DIR: root,
    XSWARM_DATA_DIR: dataDir,
  };
  try {
    const addOut = JSON.parse(
      execFileSync(
        XSWARM_BIN,
        ['add', '--engine', 'antigravity', '--name', 'verifier', '--brief', 'Check tests', '--json'],
        { env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv }, encoding: 'utf-8' }
      )
    );
    assert.equal(addOut.swarm_id, coordConv);

    // Worker joins once with --swarm, then posts without passing --swarm or --agent.
    execFileSync(
      XSWARM_BIN,
      ['join', '--swarm', coordConv, '--name', 'verifier'],
      { env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: workerConv }, encoding: 'utf-8' }
    );
    const postOut = JSON.parse(
      execFileSync(
        XSWARM_BIN,
        ['post', '@coordinator [done] all tests pass', '--json'],
        { env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: workerConv }, encoding: 'utf-8' }
      )
    );
    assert.equal(postOut.message.agent, 'verifier');

    // Coordinator reads without passing --swarm or --agent.
    const readOut = JSON.parse(
      execFileSync(XSWARM_BIN, ['read', '--since', '0', '--json'], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv },
        encoding: 'utf-8',
      })
    );
    assert.equal(readOut.messages.length, 2);
    assert.equal(readOut.messages[1].agent, 'verifier');

    // --limit and --seq work and unknown flags fail fast.
    const limOut = JSON.parse(
      execFileSync(XSWARM_BIN, ['read', '--since', '0', '--limit', '1', '--json'], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv },
        encoding: 'utf-8',
      })
    );
    assert.equal(limOut.messages.length, 1);
    assert.equal(limOut.truncated, true);
    assert.equal(limOut.messages[0].seq, 1);

    const seqOut = JSON.parse(
      execFileSync(XSWARM_BIN, ['read', '--seq', '2', '--json'], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv },
        encoding: 'utf-8',
      })
    );
    assert.equal(seqOut.messages.length, 1);
    assert.equal(seqOut.messages[0].seq, 2);

    assert.throws(() =>
      execFileSync(XSWARM_BIN, ['read', '--unknown-flag', '1'], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv },
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );

    // `xswarm close` posts [done], marks swarm closed, and reports Antigravity worker conv IDs.
    const closeOut = JSON.parse(
      execFileSync(XSWARM_BIN, ['close', 'All checks verified', '--json'], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: coordConv },
        encoding: 'utf-8',
      })
    );
    assert.equal(closeOut.closed, true);
    assert.match(closeOut.message.text, /^\[done\] All checks verified$/);
    assert.equal(closeOut.antigravityWorkers.length, 1);
    assert.equal(closeOut.antigravityWorkers[0].conversation_id, workerConv);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mentions inside inline backticks and fenced code blocks do not trigger wakeups', () => {
  const brief =
    'Report findings to (`@sys-sensitivity`, `@artwork-tables`, or `@manuscript-polish`).\n' +
    '```bash\nxswarm post "@verifier @all @#backend"\n```\n' +
    'Actual addressee: @verifier';
  assert.equal(mentions(brief, 'manuscript-polish'), false);
  assert.equal(mentions(brief, 'sys-sensitivity'), false);
  assert.equal(mentions(brief, 'all'), false);
  assert.equal(mentions(brief, 'verifier'), true);
  assert.deepEqual(
    mentionsOf(brief, ['verifier', 'manuscript-polish', 'sys-sensitivity']),
    { mentions: ['verifier'], all: false }
  );
  assert.deepEqual(channelMentions(brief), []);

  // Unmatched lone backtick does not swallow a real mention.
  assert.equal(mentions("don`t forget @alice and @#parser", 'alice'), true);
  assert.deepEqual(channelMentions("don`t forget @alice and @#parser"), ['parser']);
});

test('waitForBoard exits with reason=closed on coordinator [done] post or closeSwarm and tracks wait_pid', async () => {
  const { root, swarmDir } = makeTempEnv();
  try {
    initSwarm(swarmDir, { swarmId: '11111111-1111-1111-1111-111111111111', repoRoot: root });
    addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'writer',
      engine: 'antigravity',
      brief: 'Polish manuscript',
    });
    const st0 = getStatus(swarmDir);

    // 1. Coordinator posts `[done] ...` with no `@` -> worker waiter exits cleanly with reason='closed'.
    const wait1 = waitForBoard(swarmDir, {
      agent: 'writer',
      since: st0.head,
      mentionsOnly: true,
      timeoutMs: 4000,
    });
    setTimeout(() => {
      postMessage(swarmDir, { agent: 'coordinator', text: '[done] Steps 1 and 2 verified.' });
    }, 60);
    const res1 = await wait1;
    assert.equal(res1.reason, 'closed');
    assert.equal(res1.messages.length, 1);
    assert.match(res1.messages[0].text, /^\[done\]/);

    // 2. Explicit `closeSwarm` also releases a waiting worker, and a subsequent post reopens it.
    const st1 = getStatus(swarmDir);
    const wait2 = waitForBoard(swarmDir, {
      agent: 'writer',
      since: st1.head,
      mentionsOnly: true,
      timeoutMs: 4000,
    });
    setTimeout(() => {
      closeSwarm(swarmDir, { agent: 'coordinator', summary: 'Final wrap-up' });
    }, 60);
    const res2 = await wait2;
    assert.equal(res2.reason, 'closed');
    assert.equal(getStatus(swarmDir).closed, true);

    postMessage(swarmDir, { agent: 'coordinator', text: '@writer follow-up pass' });
    assert.equal(getStatus(swarmDir).closed, false);

    // 3. Stale dead wait_pid shows state='stopped' in getStatus.
    updateMemberFields(swarmDir, 'writer', (m) => {
      m.wake_mode = 'mentions';
      m.wait_pid = 99999999;
    });
    const stDead = getStatus(swarmDir);
    assert.equal(stDead.members.find((m) => m.name === 'writer').state, 'stopped');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readBoard succeeds on read-only swarm directory and isolates channel/seq/limit cursors', () => {
  const { root, swarmDir } = makeTempEnv();
  try {
    initSwarm(swarmDir, { swarmId: '11111111-1111-1111-1111-111111111111', repoRoot: root });
    channelOp(swarmDir, { agent: 'coordinator', op: 'create', channel: 'backend', topic: 'API' });
    addMembers(swarmDir, {
      swarmId: '11111111-1111-1111-1111-111111111111',
      repoRoot: root,
      name: 'reader',
      engine: 'codex',
      channels: ['backend'],
      brief: 'Watch backend',
    });
    postMessage(swarmDir, { agent: 'coordinator', channel: 'main', text: '@reader urgent main post' });
    postMessage(swarmDir, { agent: 'coordinator', channel: 'backend', text: 'backend update' });

    const beforeCursor = getStatus(swarmDir).members.find((m) => m.name === 'reader').last_read_seq;

    // Reading a specific channel or specific --seq must NOT advance global last_read_seq.
    const chRead = readBoard(swarmDir, { agent: 'reader', since: 0, channel: 'backend' });
    assert.ok(chRead.messages.some((m) => m.text === 'backend update'));
    assert.equal(getStatus(swarmDir).members.find((m) => m.name === 'reader').last_read_seq, beforeCursor);

    const seqRead = readBoard(swarmDir, { agent: 'reader', seq: 3 });
    assert.equal(seqRead.messages.length, 1);
    assert.equal(getStatus(swarmDir).members.find((m) => m.name === 'reader').last_read_seq, beforeCursor);

    // Truncated --limit advances cursor only to the last returned seq, not global head.
    const limRead = readBoard(swarmDir, { agent: 'reader', since: beforeCursor, limit: 1 });
    assert.equal(limRead.truncated, true);
    assert.equal(limRead.messages.length, 1);
    assert.equal(
      getStatus(swarmDir).members.find((m) => m.name === 'reader').last_read_seq,
      limRead.messages[0].seq
    );

    // Read-only swarm directory (simulating `codex --sandbox read-only`): both --no-cursor and default read succeed.
    chmodSync(swarmDir, 0o555);
    const roNoCursor = readBoard(swarmDir, { agent: 'reader', since: 0, updateCursor: false });
    assert.ok(roNoCursor.messages.length >= 2);
    const roDefault = readBoard(swarmDir, { agent: 'reader', since: 0, updateCursor: true });
    assert.ok(roDefault.messages.length >= 2);
    if (process.getuid?.() !== 0) {
      assert.equal(roDefault.cursor_updated, false);
    }
  } finally {
    try {
      chmodSync(swarmDir, 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test('multi-round CLI auto-creates -r2 after close and coordinator wait exits on closed or dead Codex worker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xswarm-multiround-test-'));
  const dataDir = join(root, 'swarms');
  const coordConv = '12121212-1212-1212-1212-121212121212';
  const env = {
    ...process.env,
    ANTIGRAVITY_CONVERSATION_ID: coordConv,
    XSWARM_APP_DATA_DIR: root,
    XSWARM_DATA_DIR: dataDir,
  };
  try {
    // Round 1: create, add worker, close.
    execFileSync(XSWARM_BIN, ['title', 'Round 1'], { env, encoding: 'utf-8' });
    const r1Add = JSON.parse(
      execFileSync(
        XSWARM_BIN,
        ['add', '--engine', 'antigravity', '--name', 'critic', '--brief', 'R1 brief', '--json'],
        { env, encoding: 'utf-8' }
      )
    );
    assert.equal(r1Add.swarm_id, coordConv);
    execFileSync(XSWARM_BIN, ['close', 'Round 1 done'], { env, encoding: 'utf-8' });

    // Coordinator waiting on an already-closed swarm exits immediately with reason=closed (never stalls).
    const closedWait = await waitForBoard(join(dataDir, coordConv), {
      agent: 'coordinator',
      since: 2,
      mentionsOnly: false,
      timeoutMs: 3000,
    });
    assert.equal(closedWait.reason, 'closed');

    // Round 2: starting with `title` (no --swarm) automatically creates `<conv>-r2`!
    execFileSync(XSWARM_BIN, ['title', 'Round 2'], { env, encoding: 'utf-8' });
    const r2Add = JSON.parse(
      execFileSync(
        XSWARM_BIN,
        ['add', '--engine', 'antigravity', '--name', 'critic', '--brief', 'R2 brief', '--json'],
        { env, encoding: 'utf-8' }
      )
    );
    assert.equal(r2Add.swarm_id, `${coordConv}-r2`, 'reusing worker name in fresh Round 2 succeeds');

    // Status without --swarm automatically resolves to open Round 2, not closed Round 1.
    const r2Status = JSON.parse(execFileSync(XSWARM_BIN, ['status', '--json'], { env, encoding: 'utf-8' }));
    assert.equal(r2Status.swarm_id, `${coordConv}-r2`);
    assert.equal(r2Status.title, 'Round 2');

    // Simulate a crashed Codex worker (dead PID recorded in members.json): coordinator wait wakes with worker_died.
    const r2Dir = join(dataDir, `${coordConv}-r2`);
    addMembers(r2Dir, {
      swarmId: `${coordConv}-r2`,
      repoRoot: root,
      name: 'codex-crash',
      engine: 'codex',
      brief: 'Will crash',
    });
    updateMemberFields(r2Dir, 'codex-crash', (m) => {
      m.codex_pid = 99999999;
      m.wake_mode = 'working';
    });
    const deadWait = await waitForBoard(r2Dir, {
      agent: 'coordinator',
      since: 2,
      mentionsOnly: false,
      timeoutMs: 3000,
    });
    assert.equal(deadWait.reason, 'worker_died');
    assert.deepEqual(deadWait.dead_workers, ['codex-crash']);

    // After Round 2 closes, `status` without --swarm resolves to newest round (Round 2), not Round 1.
    execFileSync(XSWARM_BIN, ['close', 'Round 2 done'], { env, encoding: 'utf-8' });
    const afterCloseStatus = JSON.parse(execFileSync(XSWARM_BIN, ['status', '--json'], { env, encoding: 'utf-8' }));
    assert.equal(afterCloseStatus.swarm_id, `${coordConv}-r2`);
    assert.equal(afterCloseStatus.closed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
